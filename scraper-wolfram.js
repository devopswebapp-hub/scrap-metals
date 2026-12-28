/**
 * ============================================================================
 * SCRAPER DE WOLFRAMIO CONCENTRADO (YATECH MATERIALS) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.yatechmaterials.com/tungsten-price/ mediante Puppeteer Stealth.
 *  2. Localizar la fila fija "Wolframite concentrate" (65% WO3) en la tabla de precios.
 *  3. Extraer el precio de consenso diario en USD/mtu (ej. "USD 810" -> 810).
 *  4. Multiplicar por 65 para obtener el precio por tonelada métrica física
 *     base 65% WO3 (810 * 65 = 52650 USD/tm), equivalente al estándar de Asian Metal.
 *  5. Actualizar únicamente el campo `leyMineral.woInt` en la colección `generalData`
 *     sin modificar ni borrar ningún otro campo del documento.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

// Activamos el modo sigilo (Stealth) para evitar bloqueos básicos
puppeteer.use(StealthPlugin());

// Inicializar Firebase Admin usando el secreto almacenado en GitHub Actions
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// URL pública y fija del índice diario de tungsteno
const TARGET_URL = "https://www.yatechmaterials.com/tungsten-price/";

// Factor de conversión: 1 tonelada métrica base 65% WO3 contiene 65 unidades (mtu)
const FACTOR_BASE_65_MTU = 65;

/**
 * Función auxiliar: Cierra cualquier banner de cookies o modal si apareciera
 * @param {import('puppeteer').Page} page - Página activa de Puppeteer
 */
async function limpiarCookiesYModales(page) {
  try {
    await page.evaluate(() => {
      const selectores = [
        "#onetrust-accept-btn-handler",
        "[class*='cookie'] button",
        "[id*='cookie'] button",
        "button[aria-label='Close']",
      ];
      for (const selector of selectores) {
        const btn = document.querySelector(selector);
        if (btn) btn.click();
      }
    });
  } catch (e) {
    // Continuar normalmente si no existen banners
  }
}

/**
 * Función principal: Extrae el precio de Wolframite concentrate (USD/mtu),
 * lo convierte a USD/tm (base 65% WO3) y actualiza `leyMineral.woInt` en Firestore.
 */
async function actualizarWolframYatech() {
  let browser;
  let exitCode = 0;

  try {
    // 1. Lanzar navegador en modo visual (funciona con xvfb-run en Linux/GitHub Actions)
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

    let precioUsdPorMtu = null;

    // 2. Bucle con hasta 3 intentos por si hay latencia de red
    for (let intento = 1; intento <= 3; intento++) {
      if (precioUsdPorMtu !== null) break;

      console.log(`Intento ${intento}/3: Navegando a ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperar 4 segundos a que cargue el contenido HTML completo
      await new Promise((r) => setTimeout(r, 4000));
      await limpiarCookiesYModales(page);

      // 3. Extraer el precio USD/mtu de "Wolframite concentrate" desde el DOM
      const resultadoDom = await page.evaluate(() => {
        const textoPagina = document.body.innerText || "";

        // Patrón 1 (Tarjeta superior o tabla principal):
        // Ejemplo real:
        // Wolframite concentrate
        // 5,408mtu
        // ≈ USD 810/mtu
        const matchTarjeta = textoPagina.match(
          /Wolframite concentrate[\s\S]{0,120}?USD\s*([\d,]+(?:\.\d+)?)\s*\/mtu/i
        );
        if (matchTarjeta && matchTarjeta[1]) {
          return {
            metodo: "Tarjeta resumen (Wolframite concentrate USD/mtu)",
            valorCrudo: matchTarjeta[1],
          };
        }

        // Patrón 2 (Tabla detallada):
        // Wolframite concentrate 65% WO3 | 5,408 CNY/mtu | USD 810
        const matchTabla = textoPagina.match(
          /Wolframite concentrate[\s\S]{0,150}?CNY\/mtu[\s\S]{0,60}?USD\s*([\d,]+(?:\.\d+)?)/i
        );
        if (matchTabla && matchTabla[1]) {
          return {
            metodo: "Tabla detallada (65% WO3 USD/mtu)",
            valorCrudo: matchTabla[1],
          };
        }

        // Diagnóstico si fallara
        const lineasDebug = textoPagina
          .split("\n")
          .filter((l) => l.toLowerCase().includes("wolframite"))
          .slice(0, 5);

        return { debug: lineasDebug };
      });

      if (resultadoDom && resultadoDom.valorCrudo) {
        const numeroLimpio = parseFloat(
          String(resultadoDom.valorCrudo).replace(/,/g, "").trim()
        );

        // Validación de rango lógico para wolframita en USD/mtu (entre 100 y 5,000 USD/mtu)
        if (!isNaN(numeroLimpio) && numeroLimpio > 100 && numeroLimpio < 5000) {
          precioUsdPorMtu = numeroLimpio;
          console.log(
            `¡Dato capturado! (${resultadoDom.metodo}) -> ${precioUsdPorMtu} USD/mtu`
          );
          break;
        }
      }

      const titulo = await page.title().catch(() => "Desconocido");
      console.log(`Intento ${intento} sin éxito. Título: "${titulo}"`);
      if (resultadoDom && resultadoDom.debug) {
        console.log("Líneas detectadas con 'Wolframite':", resultadoDom.debug);
      }
    }

    // Validación final antes de tocar Firestore
    if (precioUsdPorMtu === null) {
      throw new Error(
        "No se pudo extraer el precio de 'Wolframite concentrate' tras 3 intentos."
      );
    }

    // 4. Convertir de USD/mtu a USD/tm física base 65% WO3 (multiplicando por 65)
    // Ejemplo: 810 USD/mtu * 65 = 52650 USD/tm
    const precioWolframUsdTm = Number((precioUsdPorMtu * FACTOR_BASE_65_MTU).toFixed(2));
    console.log(
      `Conversión a tonelada (base 65% WO3): ${precioUsdPorMtu} USD/mtu × ${FACTOR_BASE_65_MTU} = ${precioWolframUsdTm} USD/tm`
    );

    // 5. Actualizar únicamente `leyMineral.woInt` en la colección `generalData`
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    await docRef.update({
      "leyMineral.woInt": precioWolframUsdTm,
    });

    console.log(
      `Documento ${docRef.id} actualizado con éxito -> leyMineral.woInt = ${precioWolframUsdTm} USD/tm`
    );
  } catch (error) {
    console.error("Error en el proceso de Wolframio:", error);
    exitCode = 1;
  } finally {
    // 6. Cierre ordenado del navegador antes de finalizar el proceso
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

// Ejecutar el scraper
actualizarWolframYatech();
