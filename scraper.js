/**
 * ============================================================================
 * SCRAPER DE METALES NO FERROSOS (LME) CON EVASIÓN TURNSTILE -> FIRESTORE
 * ============================================================================
 */

const admin = require("firebase-admin");
const { connect } = require("puppeteer-real-browser");

// Inicializar Firebase Admin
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

async function actualizarGeneralDataLME() {
  let browser;
  let exitCode = 0;

  try {
    // 1. Conectar usando puppeteer-real-browser con resolución automática de Turnstile
    const session = await connect({
      headless: false,
      turnstile: true, // Resuelve automáticamente el desafío "Just a moment..." de Cloudflare
      args: ["--no-sandbox", "--disable-setuid-sandbox"],
      customConfig: {},
      connectOption: {
        defaultViewport: { width: 1366, height: 768 },
      },
    });

    browser = session.browser;
    const page = session.page;

    let json8Metales = null;

    // 2. Interceptar el JSON de 8 metales cuando Cloudflare libere la página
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

    console.log(`Navegando a ${TARGET_URL} ...`);
    await page.goto(TARGET_URL, {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    // 3. Esperar hasta 45 segundos a que Turnstile resuelva y carguen los datos
    for (let seg = 1; seg <= 45; seg++) {
      if (json8Metales) break;

      const titulo = await page.title().catch(() => "");
      if (seg % 5 === 0) {
        console.log(`Estado (${seg}s) -> Título: "${titulo}"`);
      }

      if (titulo.includes("Non-ferrous metals")) {
        // Aceptar cookies si aparecen y hacer scroll
        try {
          const btnCookies = await page.$("#onetrust-accept-btn-handler");
          if (btnCookies) await btnCookies.click();
        } catch (e) {}

        await page.evaluate(() => window.scrollBy(0, 400));
      }

      await new Promise((r) => setTimeout(r, 1000));
    }

    if (!json8Metales) {
      throw new Error("No se capturó el JSON de 8 metales tras 45 segundos.");
    }

    // 4. Mapear los 6 metales por DatasourceId
    const metalesMapeados = {};
    for (const item of json8Metales) {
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

    // 5. Actualizar Firebase Firestore sin afectar otros campos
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
    if (browser) await browser.close();
    process.exit(exitCode);
  }
}

actualizarGeneralDataLME();
