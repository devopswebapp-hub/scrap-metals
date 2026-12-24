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

    let json8Metales = null;

    // Escuchar respuestas de la API en todo momento
    page.on("response", async (response) => {
      const url = response.url();
      if (url.includes("metal-block")) {
        console.log(`Petición metal-block detectada -> Status: ${response.status()}`);
        if (response.status() === 200) {
          try {
            const json = await response.json();
            if (Array.isArray(json) && json.length === 8) {
              console.log("¡JSON de 8 metales capturado correctamente!");
              json8Metales = json;
            }
          } catch (e) {
            // Ignorar respuestas no JSON
          }
        }
      }
    });

    // Hasta 3 intentos (carga inicial + hasta 2 recargas si Cloudflare o lazy-load retrasan la API)
    for (let intento = 1; intento <= 3; intento++) {
      if (json8Metales) break;

      console.log(`Intento ${intento}/3: Cargando https://lme.com ...`);
      if (intento === 1) {
        await page.goto("https://lme.com", {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperar unos segundos y aceptar cookies si aparecen
      await new Promise((r) => setTimeout(r, 5000));
      try {
        const botonCookies = await page.$("#onetrust-accept-btn-handler");
        if (botonCookies) {
          await botonCookies.click();
          console.log("Banner de cookies aceptado.");
          await new Promise((r) => setTimeout(r, 2000));
        }
      } catch (e) {}

      // Hacer scroll suave y mover el ratón para activar scripts diferidos
      await page.mouse.move(300, 300);
      await page.evaluate(async () => {
        window.scrollBy(0, 400);
        await new Promise((r) => setTimeout(r, 1500));
        window.scrollBy(0, 700);
      });

      // Esperar hasta 20 segundos en este intento a que llegue el JSON
      for (let seg = 0; seg < 20; seg++) {
        if (json8Metales) break;
        await new Promise((r) => setTimeout(r, 1000));
      }

      if (!json8Metales) {
        const tituloActual = await page.title().catch(() => "Desconocido");
        console.log(`Intento ${intento} sin éxito. Título en pantalla: "${tituloActual}"`);
      }
    }

    if (!json8Metales) {
      throw new Error("No se capturó el JSON de 8 metales tras 3 intentos.");
    }

    // Mapear los 6 metales por DatasourceId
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

    // Actualizar Firebase Firestore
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
    if (browser) {
      await browser.close();
    }
    // Salir limpiamente después de cerrar el navegador para evitar el error de xvfb-run
    process.exit(exitCode);
  }
}

actualizarGeneralDataLME();
