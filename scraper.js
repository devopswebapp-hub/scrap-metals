/**
 * ============================================================================
 * SCRAPER DE METALES LME (DESDE WESTMETALL) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.westmetall.com/en/markdaten.php (sin bloqueo Cloudflare).
 *  2. Localizar la sección "Official LME-Prices in US Dollar" -> columna "Settlement Kasse".
 *  3. Extraer los 6 metales: Copper, Tin, Lead, Zinc, Aluminium y Nickel.
 *  4. Actualizar únicamente sus campos en `generalData` -> `leyMineral` sin
 *     afectar ni sobrescribir el resto de los campos del documento.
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

// URL oficial de datos de mercado de Westmetall en inglés
const TARGET_URL = "https://www.westmetall.com/en/markdaten.php";

// Mapeo exacto: Nombre del metal en la tabla de Westmetall -> Campo en Firestore
const MAPA_METALES_WESTMETALL = {
  copper: "cuInt",
  tin: "snInt",
  lead: "pbInt",
  zinc: "znInt",
  aluminium: "alInt",
  nickel: "niInt",
};

/**
 * Función auxiliar: Limpia el texto numérico de la tabla (ej. "11,946.00" -> 11946)
 * @param {string} textoCrudo - Cadena extraída de la celda HTML
 * @returns {number|null}
 */
function limpiarPrecio(textoCrudo) {
  if (!textoCrudo) return null;
  const limpio = String(textoCrudo).replace(/,/g, "").trim();
  const numero = parseFloat(limpio);
  return isNaN(numero) ? null : numero;
}

/**
 * Función principal: Extrae los precios Settlement Kasse de Westmetall
 * y los actualiza en Firestore.
 */
async function actualizarMetalesWestmetall() {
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

    console.log(`Navegando a ${TARGET_URL} ...`);
    await page.goto(TARGET_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    // Esperar a que la tabla de precios LME esté presente en el DOM
    await page.waitForSelector("table", { timeout: 20000 });

    // Extraer los datos de la primera tabla ("Official LME-Prices in US Dollar")
    const datosExtraidos = await page.evaluate(() => {
      const tablas = Array.from(document.querySelectorAll("table"));
      const resultados = {};

      // Buscamos la tabla que contiene el encabezado "Settlement Kasse"
      const tablaLME = tablas.find((t) =>
        (t.innerText || "").includes("Settlement Kasse")
      );

      if (!tablaLME) return null;

      const filas = Array.from(tablaLME.querySelectorAll("tr"));
      for (const fila of filas) {
        const celdas = Array.from(fila.querySelectorAll("td, th")).map((c) =>
          c.innerText.trim()
        );

        // Estructura esperada de fila en Westmetall:
        // celdas[0] = "Copper"
        // celdas[1] = "11,946.00" (Settlement Kasse / Cash)
        // celdas[2] = "12,000.00" (3 months)
        if (celdas.length >= 2) {
          const nombreMetal = celdas[0].toLowerCase().trim();
          const precioCash = celdas[1];
          if (nombreMetal && precioCash) {
            resultados[nombreMetal] = precioCash;
          }
        }
      }

      return resultados;
    });

    if (!datosExtraidos) {
      throw new Error("No se encontró la tabla 'Settlement Kasse' en Westmetall.");
    }

    // Mapear y validar los 6 metales requeridos
    const metalesMapeados = {};
    for (const [nombreWeb, campoFirestore] of Object.entries(MAPA_METALES_WESTMETALL)) {
      const valorCrudo = datosExtraidos[nombreWeb];
      const valorNumerico = limpiarPrecio(valorCrudo);

      if (valorNumerico !== null && valorNumerico > 0) {
        metalesMapeados[campoFirestore] = valorNumerico;
      }
    }

    const llavesEsperadas = Object.values(MAPA_METALES_WESTMETALL);
    const faltantes = llavesEsperadas.filter((k) => metalesMapeados[k] === undefined);

    if (faltantes.length > 0) {
      console.log("Datos crudos leídos de la tabla:", datosExtraidos);
      throw new Error(`Faltaron metales por mapear: ${faltantes.join(", ")}`);
    }

    // Localizar el documento en 'generalData' y actualizar SOLO los 6 campos
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    const actualizacionParcial = {};
    for (const [clave, valor] of Object.entries(metalesMapeados)) {
      actualizacionParcial[`leyMineral.${clave}`] = Number(valor);
    }

    await docRef.update(actualizacionParcial);
    console.log(`Documento ${docRef.id} actualizado con éxito desde Westmetall:`, metalesMapeados);
  } catch (error) {
    console.error("Error en el proceso de Westmetall:", error);
    exitCode = 1;
  } finally {
    if (browser) await browser.close();
    process.exit(exitCode);
  }
}

actualizarMetalesWestmetall();
