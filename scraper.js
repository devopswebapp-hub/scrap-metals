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

    let json8Metales = null;

    // 1. Escuchar TODAS las respuestas de red desde el primer milisegundo
    page.on("response", async (response) => {
      const url = response.url();
      if (url.includes("/api/")) {
        console.log(`API detectada (${response.status()}): ${url}`);
      }

      if (url.includes("metal-block") && response.status() === 200) {
        try {
          const json = await response.json();
          if (Array.isArray(json) && json.length === 8) {
            console.log("¡JSON de 8 metales capturado correctamente!");
            json8Metales = json;
          }
        } catch (e) {
          // Ignorar si no es JSON
        }
      }
    });

    console.log("Abriendo LME en navegador virtual...");
    await page.goto("https://www.lme.com/metals/non-ferrous", {
      waitUntil: "networkidle2",
      timeout: 60000,
    });

    // 2. Si aún no llegó el JSON, intentar aceptar cookies y hacer scroll para disparar lazy-load
    if (!json8Metales) {
      console.log("Esperando carga dinámica y haciendo scroll...");
      try {
        // Intentar cerrar banner de cookies si bloquea scripts
        const botonCookies = await page.$("#onetrust-accept-btn-handler");
        if (botonCookies) {
          await botonCookies.click();
          console.log("Banner de cookies aceptado.");
        }
      } catch (e) {}

      // Hacer scroll progresivo por la página
      await page.evaluate(async () => {
        window.scrollBy(0, 500);
        await new Promise((r) => setTimeout(r, 1500));
        window.scrollBy(0, 800);
      });

      // Esperar hasta 25 segundos más verificando cada segundo si ya llegó el JSON
      for (let i = 0; i < 25; i++) {
        if (json8Metales) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    if (!json8Metales) {
      throw new Error("La página cargó pero no se capturó el JSON de 8 metales.");
    }

    // 3. Mapear los 6 metales por DatasourceId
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

    // 4. Actualizar Firebase Firestore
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
