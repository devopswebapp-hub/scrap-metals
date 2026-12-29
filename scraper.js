/**
 * ============================================================================
 * SCRAPER DE METALES LME (DESDE WESTMETALL) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.westmetall.com/en/markdaten.php (sin bloqueo Cloudflare).
 *  2. Leer la columna "Settlement Kasse" de "Official LME-Prices in US Dollar".
 *  3. Si es día feriado en Londres y la tabla muestra "-", conservar los valores
 *     actuales en Firebase y finalizar sin error (check verde).
 *  4. Si hay precios válidos, actualizar únicamente `generalData` -> `leyMineral`.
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
const TARGET_URL = "https://www.westmetall.com/en/markdaten.php";

// Mapeo exacto: Nombre del metal en Westmetall -> Campo en Firestore
const MAPA_METALES_WESTMETALL = {
  copper: "cuInt",
  tin: "snInt",
  lead: "pbInt",
  zinc: "znInt",
  aluminium: "alInt",
  nickel: "niInt",
};

/**
 * Limpia el texto numérico de la tabla (ej. "11,946.00" -> 11946)
 * Devuelve null si el valor es "-" (día feriado / mercado cerrado).
 */
function limpiarPrecio(textoCrudo) {
  if (!textoCrudo) return null;
  const texto = String(textoCrudo).trim();
  if (texto === "-" || texto === "" || texto === "n.a.") return null;

  const limpio = texto.replace(/,/g, "");
  const numero = parseFloat(limpio);
  return isNaN(numero) ? null : numero;
}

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

    await page.waitForSelector("table", { timeout: 20000 });

    const datosExtraidos = await page.evaluate(() => {
      const tablas = Array.from(document.querySelectorAll("table"));
      const resultados = {};

      const tablaLME = tablas.find((t) =>
        (t.innerText || "").includes("Settlement Kasse")
      );

      if (!tablaLME) return null;

      const filas = Array.from(tablaLME.querySelectorAll("tr"));
      for (const fila of filas) {
        const celdas = Array.from(fila.querySelectorAll("td, th")).map((c) =>
          c.innerText.trim()
        );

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

    // Verificar si todos los metales vienen con "-" (día feriado en la LME)
    const valoresCrudos = Object.keys(MAPA_METALES_WESTMETALL).map(
      (k) => datosExtraidos[k]
    );
    const esDiaFeriado = valoresCrudos.every((v) => v === "-");

    if (esDiaFeriado) {
      console.log(
        `Aviso: La tabla de Westmetall muestra "-" para la fecha (${datosExtraidos["official lme-prices in us dollar"] || "feriado"}). La LME estuvo cerrada; se conservan los últimos precios vigentes en Firestore.`
      );
      return; // Sale limpiamente con exitCode = 0 (check verde en GitHub Actions)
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

    // Actualizar Firebase Firestore sin afectar otros campos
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
