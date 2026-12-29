/**
 * ============================================================================
 * SCRAPER DE ANTIMONIO (SHANGHAI METALS MARKET - SMM) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.metal.com/antimony mediante Puppeteer Stealth y xvfb.
 *  2. Cerrar banners de cookies o modales de inicio de sesión.
 *  3. Esperar de forma activa (hasta 25s por intento) a que React cargue los dígitos
 *     numéricos del precio junto a "USD/tonne" en la cabecera pública.
 *  4. Actualizar únicamente el campo `leyMineral.sbInt` en `generalData`.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

// Inicializar Firebase Admin con el secreto configurado en GitHub Actions
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();
const TARGET_URL = "https://www.metal.com/antimony";

/**
 * Limpia cadenas numéricas extraídas del HTML (ej. "12,139.04" -> 12139.04)
 * @param {string} textoCrudo
 * @returns {number|null}
 */
function limpiarPrecioNumerico(textoCrudo) {
  if (!textoCrudo) return null;
  const soloNumeros = String(textoCrudo).replace(/[^0-9.]/g, "").trim();
  const numero = parseFloat(soloNumeros);
  return isNaN(numero) ? null : numero;
}

/**
 * Cierra banners de cookies y elimina ventanas emergentes (modales)
 * @param {import('puppeteer').Page} page
 */
async function gestionarCookiesYModales(page) {
  try {
    await page.evaluate(() => {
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
      const overlays = document.querySelectorAll(".ant-modal-wrap, .ant-modal-mask");
      overlays.forEach((capa) => capa.remove());
    });
  } catch (error) {
    // Continuar si no hay modales
  }
}

async function actualizarAntimonioShanghai() {
  let browser;
  let exitCode = 0;

  try {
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

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    );

    let precioAntimonioUSD = null;

    // Bucle con hasta 3 intentos
    for (let intento = 1; intento <= 3; intento++) {
      if (precioAntimonioUSD !== null) break;

      console.log(`Intento ${intento}/3: Cargando ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "networkidle2",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "networkidle2", timeout: 60000 });
      }

      await gestionarCookiesYModales(page);
      await page.mouse.move(400, 300);

      // Espera activa de hasta 25 segundos verificando cada segundo si ya aparecieron los dígitos junto a USD/tonne
      for (let seg = 1; seg <= 25; seg++) {
        await gestionarCookiesYModales(page);

        const resultadoHtml = await page.evaluate(() => {
          const textoCompleto = document.body.innerText || "";

          // Patrón 1: Busca "China Antimony 99.70% Sb min" seguido de un número con decimales antes de "USD/tonne"
          const matchExacto = textoCompleto.match(
            /China Antimony 99\.70% Sb min[\s\S]{0,120}?([\d,]+\.\d+)\s*USD\/tonne/i
          );
          if (matchExacto && matchExacto[1]) {
            return {
              metodo: "Cabecera HTML exacta (China Antimony 99.70% Sb min)",
              valorCrudo: matchExacto[1],
            };
          }

          // Patrón 2: Busca cualquier bloque superior con "Antimony" y número antes de "USD/tonne"
          const matchRespaldo = textoCompleto.match(
            /Antimony[\s\S]{0,150}?([\d,]+\.\d+)\s*USD\/tonne/i
          );
          if (matchRespaldo && matchRespaldo[1]) {
            return {
              metodo: "Cabecera HTML general (Antimony USD/tonne)",
              valorCrudo: matchRespaldo[1],
            };
          }

          // Devolver fragmento alrededor de "China Antimony 99.70% Sb min" para diagnóstico
          const idx = textoCompleto.indexOf("China Antimony 99.70% Sb min");
          const fragmento =
            idx !== -1
              ? textoCompleto.substring(idx, idx + 140).replace(/\n+/g, " | ")
              : "No encontrado en DOM";

          return { fragmento };
        });

        if (resultadoHtml && resultadoHtml.valorCrudo) {
          const valorLimpio = limpiarPrecioNumerico(resultadoHtml.valorCrudo);
          if (valorLimpio !== null && valorLimpio > 1000 && valorLimpio < 100000) {
            precioAntimonioUSD = valorLimpio;
            console.log(
              `¡Dato capturado en el segundo ${seg}! (${resultadoHtml.metodo}) -> ${precioAntimonioUSD} USD/tonne`
            );
            break;
          }
        }

        // Si llegamos al segundo 25 sin éxito, imprimimos exactamente qué texto hay alrededor de la cabecera
        if (seg === 25) {
          console.log(
            `Intento ${intento} agotado. Texto en cabecera: "${resultadoHtml.fragmento}"`
          );
        }

        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    if (precioAntimonioUSD === null) {
      throw new Error(
        "No se pudo extraer el precio HTML de 'China Antimony 99.70% Sb min' tras 3 intentos."
      );
    }

    // Actualizar únicamente `leyMineral.sbInt` en la colección `generalData`
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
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
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

actualizarAntimonioShanghai();
