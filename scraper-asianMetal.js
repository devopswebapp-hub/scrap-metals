/**
 * ============================================================================
 * SCRAPER DE WOLFRAMIO CONCENTRADO (ASIAN METAL) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir la versión de escritorio de Asian Metal en inglés.
 *  2. Gestionar posibles bloqueos, ventanas emergentes o banners de cookies.
 *  3. Localizar en la tabla principal la fila "Tungsten Ore - WO3 55%min EXW China".
 *  4. Extraer su cotización diaria ("Latest Average", ej. 337,500) y convertirla a número.
 *  5. Actualizar únicamente el campo `leyMineral.woInt` en la colección `generalData`.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

// Activamos el modo sigilo (Stealth) para evitar bloqueos anti-bot básicos
puppeteer.use(StealthPlugin());

// Inicializamos la conexión con Firebase usando el secreto de GitHub Actions
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// URL objetivo (versión PC en inglés donde se renderiza la tabla de precios)
const TARGET_URL = "https://www.asianmetal.com/indexEn.shtml?pc=1";

/**
 * Función auxiliar: Limpia el texto extraído de la celda HTML (ej. "337,500" -> 337500)
 * @param {string} textoCrudo - Cadena extraída del <td> de la tabla
 * @returns {number|null} - Valor numérico limpio o null si no es válido
 */
function limpiarValorNumerico(textoCrudo) {
  if (!textoCrudo) return null;
  const soloNumeros = String(textoCrudo).replace(/,/g, "").trim();
  const numero = parseFloat(soloNumeros);
  return isNaN(numero) ? null : numero;
}

/**
 * Obtiene el tipo de cambio oficial diario de USD a CNY (RMB)
 * utilizando dos APIs públicas gratuitas (principal + respaldo).
 * @returns {Promise<number>} - Cantidad de yuanes (CNY/RMB) por 1 USD (ej. 6.71)
 */
async function obtenerTipoCambioUsdCny() {
  // 1. Fuente principal: Frankfurter (datos del Banco Central Europeo, sin API key)
  try {
    const resp = await fetch("https://frankfurter.app");
    if (resp.ok) {
      const data = await resp.json();
      if (data && data.rates && data.rates.CNY) {
        return Number(data.rates.CNY);
      }
    }
  } catch (e) {
    console.warn("Fallo en fuente principal de divisas, probando respaldo...");
  }

  // 2. Fuente de respaldo: Open ExchangeRate-API (gratuita, sin API key)
  const respBackup = await fetch("https://er-api.com");
  if (!respBackup.ok) {
    throw new Error("No se pudo obtener el tipo de cambio USD/CNY de ninguna API.");
  }
  const dataBackup = await respBackup.json();
  if (!dataBackup || !dataBackup.rates || !dataBackup.rates.CNY) {
    throw new Error("Respuesta inválida al consultar el tipo de cambio USD/CNY.");
  }

  return Number(dataBackup.rates.CNY);
}


/**
 * Función auxiliar: Intenta cerrar cualquier banner de cookies o modal publicitario
 * que pueda cubrir la página al cargar.
 * @param {import('puppeteer').Page} page - Instancia de la página activa
 */
async function manejarCookiesYModales(page) {
  try {
    await page.evaluate(() => {
      // Buscamos botones comunes de aceptación de cookies o cierre de popups
      const selectores = [
        "#onetrust-accept-btn-handler",
        ".cc-btn.cc-dismiss",
        "[class*='cookie'] button",
        "[id*='cookie'] button",
        ".close-btn",
        ".modal-close",
      ];
      for (const selector of selectores) {
        const btn = document.querySelector(selector);
        if (btn) btn.click();
      }
    });
  } catch (error) {
    // Si no existen banners, continuamos sin interrumpir el flujo
  }
}

/**
 * Función principal: Ejecuta el navegador, extrae el precio de Tungsten Ore
 * y actualiza el documento en Firestore.
 */
async function actualizarWolframAsianMetal() {
  let browser;
  let exitCode = 0;

  try {
    // 1. Lanzar navegador en modo visual (requiere xvfb-run en Linux/GitHub Actions)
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

    let precioWolfram = null;
    let detalleFilaEncontrada = null;

    // 2. Sistema de reintentos (hasta 3 intentos por si la web tarda en responder)
    for (let intento = 1; intento <= 3; intento++) {
      if (precioWolfram !== null) break;

      console.log(`Intento ${intento}/3: Navegando a ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperamos 5 segundos a que carguen las tablas dinámicas de Asian Metal
      await new Promise((r) => setTimeout(r, 5000));

      // 3. Validar y cerrar cookies/modales si aparecen
      await manejarCookiesYModales(page);

      // Simulamos desplazamiento suave para asegurar que todo el DOM esté renderizado
      await page.mouse.move(400, 300);
      await page.evaluate(() => window.scrollBy(0, 500));
      await new Promise((r) => setTimeout(r, 2000));

      // 4. Buscar en el DOM la fila (<tr>) correspondiente a Tungsten Ore
      const resultadoDom = await page.evaluate(() => {
        const filas = Array.from(document.querySelectorAll("tr"));

        for (const fila of filas) {
          const textoFila = fila.innerText || "";

          // Filtramos exactamente la fila del concentrado de wolframio
          if (
            textoFila.includes("Tungsten Ore") &&
            textoFila.includes("WO3 55%min")
          ) {
            const celdas = Array.from(fila.querySelectorAll("td, th")).map((td) =>
              td.innerText.trim()
            );

            // Estructura esperada de celdas:
            // [0]: "Tungsten Ore - WO3 55%min EXW China RMB/mt 65-basis 2026-12-23"
            // [1]: "337,500" (Latest Average)
            if (celdas.length >= 2) {
              return {
                itemDescripcion: celdas[0].replace(/\s+/g, " "),
                valorCrudo: celdas[1],
              };
            }
          }
        }
        return null;
      });

      if (resultadoDom && resultadoDom.valorCrudo) {
        const valorLimpio = limpiarValorNumerico(resultadoDom.valorCrudo);
        if (valorLimpio !== null && valorLimpio > 0) {
          precioWolfram = valorLimpio;
          detalleFilaEncontrada = resultadoDom;
          console.log(
            `¡Dato capturado! Fila: "${detalleFilaEncontrada.itemDescripcion}" -> Valor: ${precioWolfram}`
          );
          break;
        }
      }

      const tituloPagina = await page.title().catch(() => "Desconocido");
      console.log(
        `Intento ${intento} sin éxito. Título actual de la página: "${tituloPagina}"`
      );
    }

    // Validación de seguridad: si tras 3 intentos no se obtuvo el precio, abortamos sin tocar Firebase
    if (precioWolfram === null) {
      throw new Error(
        "No se pudo extraer el precio de 'Tungsten Ore - WO3 55%min' tras 3 intentos."
      );
    }

    // 5. Obtener tipo de cambio del día y convertir de RMB/tm a USD/tm
    const tasaUsdCny = await obtenerTipoCambioUsdCny();
    const precioWolframUSD = Number((precioWolfram / tasaUsdCny).toFixed(2));

    console.log(
      `Conversión diaria: ${precioWolfram} RMB/tm ÷ ${tasaUsdCny} CNY/USD = ${precioWolframUSD} USD/tm`
    );

    // 6. Localizar el documento en 'generalData' y actualizar solo 'leyMineral.woInt'
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    await docRef.update({
      "leyMineral.woInt": precioWolframUSD,
    });

    console.log(
      `Documento ${docRef.id} actualizado correctamente -> leyMineral.woInt = ${precioWolframUSD} USD/tm`
    );

  } catch (error) {
    console.error("Error en el proceso de Asian Metal:", error);
    exitCode = 1;
  } finally {
    // 7. Cierre ordenado del navegador antes de finalizar el proceso en GitHub Actions
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

// Ejecución del script
actualizarWolframAsianMetal();
