/**
 * ============================================================================
 * SCRAPER DE METALES NO FERROSOS (LME) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.lme.com/metals/non-ferrous con Puppeteer Stealth + xvfb.
 *  2. Esperar de forma pasiva a que Cloudflare resuelva "Just a moment..." sin
 *     recargar la página a mitad del desafío.
 *  3. Interceptar automáticamente la respuesta JSON de 8 metales de la página.
 *  4. Actualizar únicamente los 6 metales en `generalData` -> `leyMineral`.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// Mapeo fijo de DatasourceId de LME -> Campos en Firestore
const MAPA_DATASOURCE_IDS = {
  "1b72897c-6a30-480c-a74a-cfc2faaaff16": "alInt", // Aluminium
  "fc09fcde-6438-4834-9221-98da9ed54eea": "cuInt", // Copper
  "b411edcc-fc99-4da8-ba18-da82b8a5dad4": "znInt", // Zinc
  "6326cb5f-0770-4ba6-a3b4-871ecf0566f7": "niInt", // Nickel
  "14f25c1d-fd36-459d-a228-e088180bfb75": "pbInt", // Lead
  "1dcd0785-8af8-4df3-aae0-084e9a686654": "snInt", // Tin
};

const TARGET_URL = "https://www.lme.com/metals/non-ferrous";

/**
 * Ejecuta una sesión limpia de navegador para capturar el JSON de 8 metales
 */
async function intentarCapturaLME(numeroIntento) {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: false,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-blink-features=AutomationControlled",
        "--window-size=1366,768",
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });

    let json8Metales = null;

    // Escuchar las respuestas de red que dispara automáticamente /metals/non-ferrous
    page.on("response", async (response) => {
      const url = response.url();
      if (url.includes("metal-block") && response.status() === 200) {
        try {
          const json = await response.json();
          if (Array.isArray(json) && json.length === 8) {
            console.log("¡JSON de 8 metales capturado correctamente!");
            json8Metales = json;
          }
        } catch (e) {}
      }
    });

    console.log(`Intento ${numeroIntento}/3: Navegando a ${TARGET_URL} ...`);
    await page.goto(TARGET_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    // Esperar hasta 35 segundos a que Cloudflare resuelva y cargue la tabla
    for (let seg = 1; seg <= 35; seg++) {
      if (json8Metales) return json8Metales;

      const titulo = await page.title().catch(() => "");

      if (titulo.includes("Just a moment") || titulo.includes("Attention Required")) {
        if (seg % 5 === 0) {
          console.log(`Esperando verificación de Cloudflare (${seg}s)...`);
          await page.mouse.move(450 + seg * 2, 290);
        }
      } else if (titulo.includes("Non-ferrous metals")) {
        // Ya cargó la página real: aceptar cookies y hacer scroll suave para disparar la tabla
        try {
          const btnCookies = await page.$("#onetrust-accept-btn-handler");
          if (btnCookies) await btnCookies.click();
        } catch (e) {}

        await page.evaluate(() => window.scrollBy(0, 450));
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    const tituloFinal = await page.title().catch(() => "Desconocido");
    console.log(`Intento ${numeroIntento} sin éxito. Título final: "${tituloFinal}"`);
    return null;
  } finally {
    if (browser) await browser.close();
  }
}

async function actualizarGeneralDataLME() {
  let exitCode = 0;

  try {
    let listaCruda = null;

    // Hasta 3 intentos abriendo sesión limpia cada vez si Cloudflare bloquea la sesión
    for (let intento = 1; intento <= 3; intento++) {
      listaCruda = await intentarCapturaLME(intento);
      if (listaCruda) break;
    }

    if (!listaCruda) {
      throw new Error("No se capturó el JSON de 8 metales tras 3 intentos.");
    }

    // Mapear los 6 metales por DatasourceId
    const metalesMapeados = {};
    for (const item of listaCruda) {
      const id = (item.DatasourceId || "").toLowerCase();
      const campoFirestore = MAPA_DATASOURCE_IDS[id];

      if (campoFirestore && item.Value !== undefined && item.Value !== null) {
        const numero = parseFloat(String(item.Value).replace(/,/g, ""));
        if (!isNaN(numero)) {
          metalesMapeados[campoFirestore] = numero;
        }
      }
    }

    const llavesEsperadas = Object.values(MAPA_DATASOURCE_IDS);
    const faltantes = llavesEsperadas.filter((k) => metalesMapeados[k] === undefined);

    if (faltantes.length > 0) {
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
    console.log(`Documento ${docRef.id} actualizado con éxito:`, metalesMapeados);
  } catch (error) {
    console.error("Error en el proceso:", error);
    exitCode = 1;
  } finally {
    process.exit(exitCode);
  }
}

actualizarGeneralDataLME();
