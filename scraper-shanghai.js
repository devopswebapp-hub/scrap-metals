/**
 * ============================================================================
 * SCRAPER DE ANTIMONIO (SHANGHAI METALS MARKET - SMM) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.metal.com/antimony mediante Puppeteer Stealth y xvfb.
 *  2. Evadir bloqueos anti-bot y cerrar banners de cookies o modales de login.
 *  3. Leer directamente del HTML renderizado la cabecera pública de antimonio:
 *     "Antimony / China Antimony 99.70% Sb min" -> "12,096.06 USD/tonne".
 *  4. Actualizar únicamente el campo `leyMineral.sbInt` en `generalData` sin
 *     afectar ni sobrescribir el resto de los campos del documento.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

// Activamos el plugin Stealth para evitar bloqueos de detección automatizada
puppeteer.use(StealthPlugin());

// Inicializar Firebase Admin usando el secreto almacenado en GitHub Actions
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// URL pública exacta de Antimonio en Shanghai Metals Market
const TARGET_URL = "https://www.metal.com/antimony";

/**
 * Función auxiliar: Limpia cadenas numéricas extraídas del HTML
 * Ejemplo: "12,096.06" -> 12096.06
 * @param {string} textoCrudo - Texto extraído del DOM
 * @returns {number|null} - Número flotante limpio o null si no es válido
 */
function limpiarPrecioNumerico(textoCrudo) {
  if (!textoCrudo) return null;
  const soloNumeros = String(textoCrudo).replace(/[^0-9.]/g, "").trim();
  const numero = parseFloat(soloNumeros);
  return isNaN(numero) ? null : numero;
}

/**
 * Función auxiliar: Cierra banners de cookies y elimina ventanas emergentes (modales)
 * de inicio de sesión o suscripción que SMM superpone en pantalla.
 * @param {import('puppeteer').Page} page - Página activa de Puppeteer
 */
async function gestionarCookiesYModales(page) {
  try {
    await page.evaluate(() => {
      // 1. Hacer clic en botones conocidos de cierre de cookies o modales
      const selectoresCierre = [
        "#onetrust-accept-btn-handler",
        "[class*='cookie'] button",
        "[id*='cookie'] button",
        ".ant-modal-close",
        "button[aria-label='Close']",
        "[class*='modal'] [class*='close']",
      ];

      for (const selector of selectoresCierre) {
        const boton = document.querySelector(selector);
        if (boton) boton.click();
      }

      // 2. Eliminar del DOM cualquier capa oscura (overlay) que bloquee el contenido
      const overlays = document.querySelectorAll(".ant-modal-wrap, .ant-modal-mask");
      overlays.forEach((capa) => capa.remove());
    });
  } catch (error) {
    // Si no existen banners o modales, continuamos sin interrumpir la ejecución
  }
}

/**
 * Función principal: Navega a SMM, extrae el precio por tonelada del HTML
 * y actualiza exclusivamente `leyMineral.sbInt` en Firestore.
 */
async function actualizarAntimonioShanghai() {
  let browser;
  let exitCode = 0;

  try {
    // 1. Lanzar navegador en modo visual (funciona con xvfb-run en Linux/GitHub Actions)
    browser = await puppeteer.launch({
      headless: false,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--window-size=1366,768",
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });

    // Establecer User-Agent de navegador de escritorio estándar para evitar rechazos
    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    );

    let precioAntimonioUSD = null;

    // 2. Bucle de seguridad con hasta 3 intentos (carga inicial + recargas si hay demora)
    for (let intento = 1; intento <= 3; intento++) {
      if (precioAntimonioUSD !== null) break;

      console.log(`Intento ${intento}/3: Cargando ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperamos 6 segundos a que React/Next.js renderice los datos de cabecera en el HTML
      await new Promise((r) => setTimeout(r, 6000));

      // 3. Limpiar cookies y modales emergentes
      await gestionarCookiesYModales(page);
      await page.mouse.move(400, 300);

      // 4. Extraer directamente del HTML renderizado el precio de "China Antimony 99.70% Sb min"
      const resultadoHtml = await page.evaluate(() => {
        const textoCompleto = document.body.innerText || "";

        // Patrón principal: Busca "China Antimony 99.70% Sb min" seguido del precio antes de "USD/tonne"
        // Ejemplo real en HTML:
        // Antimony / China Antimony 99.70% Sb min
        // 12,096.06 USD/tonne+2.35 0.02%
        const matchExacto = textoCompleto.match(
          /China Antimony 99\.70% Sb min[\s\S]{0,120}?([\d,]+\.\d{2})\s*USD\/tonne/i
        );
        if (matchExacto && matchExacto[1]) {
          return {
            metodo: "Cabecera HTML exacta (China Antimony 99.70% Sb min)",
            valorCrudo: matchExacto[1],
          };
        }

        // Patrón secundario: Busca cualquier bloque superior con "Antimony" y "USD/tonne"
        const matchRespaldo = textoCompleto.match(
          /Antimony[\s\S]{0,150}?([\d,]+\.\d{2})\s*USD\/tonne/i
        );
        if (matchRespaldo && matchRespaldo[1]) {
          return {
            metodo: "Cabecera HTML general (Antimony USD/tonne)",
            valorCrudo: matchRespaldo[1],
          };
        }

        // Si no se encuentra, devolvemos líneas clave para diagnosticar en los logs
        const lineasDebug = textoCompleto
          .split("\n")
          .filter((l) => l.includes("Antimony") || l.includes("USD/tonne"))
          .slice(0, 6);

        return { debug: lineasDebug };
      });

      if (resultadoHtml && resultadoHtml.valorCrudo) {
        const valorLimpio = limpiarPrecioNumerico(resultadoHtml.valorCrudo);

        // Validamos que el precio esté dentro de un rango lógico para el antimonio (USD/tn)
        if (valorLimpio !== null && valorLimpio > 1000 && valorLimpio < 100000) {
          precioAntimonioUSD = valorLimpio;
          console.log(
            `¡Dato capturado! (${resultadoHtml.metodo}) -> ${precioAntimonioUSD} USD/tonne`
          );
          break;
        }
      }

      const tituloPagina = await page.title().catch(() => "Desconocido");
      console.log(`Intento ${intento} sin éxito. Título actual: "${tituloPagina}"`);
      if (resultadoHtml && resultadoHtml.debug) {
        console.log("Líneas detectadas en HTML:", resultadoHtml.debug);
      }
    }

    // Validación de seguridad: si tras 3 intentos no hay precio, abortamos sin tocar Firestore
    if (precioAntimonioUSD === null) {
      throw new Error(
        "No se pudo extraer el precio HTML de 'China Antimony 99.70% Sb min' tras 3 intentos."
      );
    }

    // 5. Localizar documento en 'generalData' y actualizar SOLO 'leyMineral.sbInt'
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;

    // Usamos notación de puntos ("leyMineral.sbInt") para no modificar ni borrar otros campos
    await docRef.update({
      "leyMineral.sbInt": Number(precioAntimonioUSD),
    });

    console.log(
      `Documento ${docRef.id} actualizado con éxito -> leyMineral.sbInt = ${precioAntimonioUSD} USD/tonne`
    );
  } catch (error) {
    console.error("Error en el proceso de Shanghai (SMM):", error);
    exitCode = 1;
  } finally {
    // 6. Cierre limpio del navegador antes de terminar el proceso en GitHub Actions
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

// Ejecutar el scraper
actualizarAntimonioShanghai();
