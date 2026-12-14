const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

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
      // headless: false funciona gracias a xvfb-run en GitHub Actions y evade mejor Cloudflare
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

    // Interceptar el JSON de 8 elementos
    const promesaJson8Metales = new Promise((resolve, reject) => {
      const timeout = setTimeout(async () => {
        const titulo = await page.title().catch(() => "Desconocido");
        reject(new Error(`Tiempo agotado (60s). Título actual de la página: "${titulo}"`));
      }, 60000);

      page.on("response", async (response) => {
        const url = response.url();
        if (url.includes("/api/trading-data/metal-block")) {
          console.log(`Respuesta detectada (${response.status()}): ${url.substring(0, 75)}...`);
          if (response.status() === 200) {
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
        }
      });
    });

    console.log("Abriendo LME en navegador virtual...");
    await page.goto("https://www.lme.com/metals/non-ferrous", {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });

    // Simular interacción humana básica por si Cloudflare muestra el desafío
    await new Promise((r) => setTimeout(r, 4000));
    await page.mouse.move(400, 300);
    await page.mouse.move(650, 450);

    const listaCruda = await promesaJson8Metales;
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

    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;

    const actualizacionParcial = {};
    for (const [clave, valor] of Object.entries(metalesMapeados)) {
      actualizacionParcial[`leyMineral.${clave}`] = new admin.firestore.Double(valor);
    }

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
