const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

puppeteer.use(StealthPlugin());

const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

async function actualizarLBMA() {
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

    let todayJson = null;

    page.on("response", async (response) => {
      const url = response.url();
      if (url.includes("today.json") && response.status() === 200) {
        try {
          const json = await response.json();
          if (json && json.gold && json.silver) {
            console.log("¡today.json de LBMA capturado correctamente!");
            todayJson = json;
          }
        } catch (e) {
          // Ignorar si no es JSON válido
        }
      }
    });

    for (let intento = 1; intento <= 3; intento++) {
      if (todayJson) break;

      console.log(`Intento ${intento}/3: Cargando https://www.lbma.org.uk/ ...`);
      if (intento === 1) {
        await page.goto("https://www.lbma.org.uk/", {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      await new Promise((r) => setTimeout(r, 5000));
      await page.mouse.move(350, 350);

      for (let seg = 0; seg < 15; seg++) {
        if (todayJson) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    if (!todayJson) {
      throw new Error("No se capturó today.json de LBMA tras 3 intentos.");
    }

    // Prioriza PM (cierre de Londres); si es media jornada y viene vacío, usa AM
    const oroRaw =
      todayJson.gold.pm && todayJson.gold.pm.usd && todayJson.gold.pm.usd !== ""
        ? todayJson.gold.pm.usd
        : todayJson.gold.am.usd;

    const plataRaw = todayJson.silver.usd;

    const oroValor = parseFloat(String(oroRaw).replace(/,/g, ""));
    const plataValor = parseFloat(String(plataRaw).replace(/,/g, ""));

    if (isNaN(oroValor) || isNaN(plataValor)) {
      throw new Error(`Valores inválidos recibidos -> Oro: ${oroRaw}, Plata: ${plataRaw}`);
    }

    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    const actualizacionParcial = {
      "leyMineral.auInt": Number(oroValor),
      "leyMineral.agInt": Number(plataValor),
    };

    await docRef.update(actualizacionParcial);
    console.log(`Documento ${docRef.id} actualizado con éxito (LBMA PM):`, actualizacionParcial);
  } catch (error) {
    console.error("Error en el proceso LBMA:", error);
    exitCode = 1;
  } finally {
    if (browser) await browser.close();
    process.exit(exitCode);
  }
}

actualizarLBMA();
