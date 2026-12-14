const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// Diccionario exacto: DatasourceId de LME -> Campo en tu mapa leyMineral
const MAPA_DATASOURCE_IDS = {
  "1b72897c-6a30-480c-a74a-cfc2faaaff16": "alInt", // Aluminium
  "fc09fcde-6438-4834-9221-98da9ed54eea": "cuInt", // Copper
  "b411edcc-fc99-4da8-ba18-da82b8a5dad4": "znInt", // Zinc
  "6326cb5f-0770-4ba6-a3b4-871ecf0566f7": "niInt", // Nickel
  "14f25c1d-fd36-459d-a228-e088180bfb75": "pbInt", // Lead
  "1dcd0785-8af8-4df3-aae0-084e9a686654": "snInt", // Tin
};

async function actualizarGeneralDataLME() {
  let browser;
  try {
    browser = await puppeteer.launch({
      headless: "new",
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
      ],
    });

    const page = await browser.newPage();
    await page.setViewport({ width: 1366, height: 768 });

    // Interceptar el JSON de 8 elementos
    const promesaJson8Metales = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Tiempo de espera agotado esperando el JSON de 8 metales."));
      }, 35000);

      page.on("response", async (response) => {
        const url = response.url();
        if (url.includes("/api/trading-data/metal-block") && response.status() === 200) {
          try {
            const json = await response.json();
            if (Array.isArray(json) && json.length === 8) {
              clearTimeout(timeout);
              resolve(json);
            }
          } catch (e) {
            // Ignorar respuestas no JSON
          }
        }
      });
    });

    console.log("Abriendo LME...");
    await page.goto("https://www.lme.com/metals/non-ferrous", {
      waitUntil: "domcontentloaded",
      timeout: 45000,
    });

    const listaCruda = await promesaJson8Metales;
    const metalesMapeados = {};

    // Recorrer el JSON y asignar cada Value según su DatasourceId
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

    // Verificar que los 6 metales se hayan extraído correctamente
    const llavesEsperadas = Object.values(MAPA_DATASOURCE_IDS);
    const faltantes = llavesEsperadas.filter((k) => metalesMapeados[k] === undefined);

    if (faltantes.length > 0) {
      throw new Error(`Faltaron metales por mapear: ${faltantes.join(", ")}`);
    }

    // Obtener el documento de la colección 'generalData'
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;

    // Preparar actualización parcial usando notación de puntos y tipo Double nativo
    const actualizacionParcial = {};
    for (const [clave, valor] of Object.entries(metalesMapeados)) {
      actualizacionParcial[`leyMineral.${clave}`] = new admin.firestore.Double(valor);
    }

    // Actualizar únicamente esos 6 campos dentro del mapa leyMineral
    await docRef.update(actualizacionParcial);

    console.log(`Documento ${docRef.id} actualizado con éxito:`, metalesMapeados);
  } catch (error) {
    console.error("Error en el proceso:", error);
    process.exit(1);
  } finally {
    if (browser) await browser.close();
  }
}

actualizarGeneralDataLME();
