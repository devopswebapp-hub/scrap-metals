/**
 * ============================================================================
 * SCRAPER DE WOLFRAMIO CONCENTRADO (ASIAN METAL) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.asianmetal.com/indexEn.shtml?pc=1 sin bloqueos.
 *  2. Localizar el bloque que contiene "Tungsten Ore" y "WO3 55%min" (en <li>, <div> o <td>).
 *  3. Extraer su cotización diaria ("Latest Average", ej. "337,500" RMB/mt).
 *  4. Consultar el tipo de cambio diario USD -> CNY (RMB) y convertirlo a USD/tm.
 *  5. Actualizar únicamente `leyMineral.woInt` en la colección `generalData`.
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
const TARGET_URL = "https://www.asianmetal.com/indexEn.shtml?pc=1";

/**
 * Limpia el texto extraído de la web (ej. "337,500" -> 337500)
 * @param {string} textoCrudo
 * @returns {number|null}
 */
function limpiarValorNumerico(textoCrudo) {
  if (!textoCrudo) return null;
  const soloNumeros = String(textoCrudo).replace(/,/g, "").trim();
  const numero = parseFloat(soloNumeros);
  return isNaN(numero) ? null : numero;
}

/**
 * Obtiene el tipo de cambio oficial diario de 1 USD a CNY (RMB)
 * adaptado al formato de array de objetos de https://api.frankfurter.dev/v2/rates
 * @returns {Promise<number>} Ej: 6.7000
 */
async function obtenerTipoCambioUsdCny() {
  // 1. Fuente principal: Frankfurter v2 (devuelve un array de objetos [{ base, quote, rate }, ...])
  try {
    const resp = await fetch("https://frankfurter.dev");
    if (resp.ok) {
      const lista = await resp.json();
      if (Array.isArray(lista) && lista.length > 0) {
        // Caso A: La API devuelve directamente base="USD" y quote="CNY"
        const directo = lista.find((r) => r.base === "USD" && r.quote === "CNY");
        if (directo && directo.rate) {
          return Number(directo.rate);
        }

        // Caso B: La API devuelve base="EUR" para todas las monedas (cálculo cruzado: CNY / USD)
        const eurCny = lista.find((r) => r.base === "EUR" && r.quote === "CNY");
        const eurUsd = lista.find((r) => r.base === "EUR" && r.quote === "USD");
        if (eurCny && eurUsd && eurCny.rate && eurUsd.rate) {
          const tasaCruzada = Number(eurCny.rate) / Number(eurUsd.rate);
          return Number(tasaCruzada.toFixed(6));
        }
      }
    }
  } catch (e) {
    console.warn("Fallo en Frankfurter v2, probando respaldo...");
  }

  // 2. Fuente de respaldo: Open ExchangeRate-API
  const respBackup = await fetch("https://er-api.com");
  if (!respBackup.ok) {
    throw new Error("No se pudo obtener el tipo de cambio USD/CNY de ninguna API.");
  }
  const dataBackup = await respBackup.json();
  if (!dataBackup || !dataBackup.rates || !dataBackup.rates.CNY) {
    throw new Error("Respuesta inválida al consultar el tipo de cambio USD/CNY.");
  }

  return Number(dataBackup.rates.CNY);
}


/**
 * Cierra posibles banners de cookies o ventanas emergentes
 * @param {import('puppeteer').Page} page
 */
async function manejarCookiesYModales(page) {
  try {
    await page.evaluate(() => {
      const selectores = [
        "#onetrust-accept-btn-handler",
        ".cc-btn.cc-dismiss",
        "[class*='cookie'] button",
        "[id*='cookie'] button",
        ".close-btn",
        ".modal-close",
      ];
      for (const selector of selectores) {
        const btn = document.querySelector(selector);
        if (btn) btn.click();
      }
    });
  } catch (error) {
    // Ignorar si no existen banners
  }
}

async function actualizarWolframAsianMetal() {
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

    let precioWolframRMB = null;

    for (let intento = 1; intento <= 3; intento++) {
      if (precioWolframRMB !== null) break;

      console.log(`Intento ${intento}/3: Navegando a ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperamos 6 segundos a que terminen de cargar los scripts de cotizaciones
      await new Promise((r) => setTimeout(r, 6000));
      await manejarCookiesYModales(page);

      // Scroll suave para asegurar renderizado completo
      await page.mouse.move(400, 300);
      await page.evaluate(() => window.scrollBy(0, 600));
      await new Promise((r) => setTimeout(r, 2000));

      // Buscar el elemento exacto en el DOM (funciona con <li>, <div>, <td> o <span>)
      const resultadoDom = await page.evaluate(() => {
        // Buscamos todos los nodos hoja o contenedores pequeños que contengan el texto clave
        const candidatos = Array.from(document.querySelectorAll("li, td, div, span, p"));

        for (const el of candidatos) {
          const texto = (el.innerText || "").trim();

          // Verificamos que sea el nodo específico del ítem (evitando contenedores gigantes como <body>)
          if (
            texto.includes("Tungsten Ore") &&
            texto.includes("WO3 55%min") &&
            texto.length < 150
          ) {
            // Caso A: El valor está en el hermano inmediato siguiente (ej. <li>Item</li><li>337,500</li>)
            let siguiente = el.nextElementSibling;
            if (siguiente && siguiente.innerText) {
              const txtSig = siguiente.innerText.trim();
              if (/^[\d,.]+$/.test(txtSig)) {
                return { descripcion: texto.replace(/\s+/g, " "), valorCrudo: txtSig };
              }
            }

            // Caso B: El padre contiene varios hijos (ej. <ul><li>Item</li><li>337,500</li>...</ul>)
            if (el.parentElement) {
              const hijos = Array.from(el.parentElement.children).map((c) =>
                c.innerText.trim()
              );
              const idx = hijos.findIndex(
                (t) => t.includes("Tungsten Ore") && t.includes("WO3 55%min")
              );
              if (idx !== -1 && hijos[idx + 1]) {
                return {
                  descripcion: hijos[idx].replace(/\s+/g, " "),
                  valorCrudo: hijos[idx + 1],
                };
              }
            }
          }
        }

        // Caso C (Respaldo por texto plano de toda la página):
        // En el texto renderizado aparece: "Tungsten Ore - WO3 55%min EXW China RMB/mt 65-basis 2026-12-23\n337,500"
        const textoCompleto = document.body.innerText || "";
        const match = textoCompleto.match(
          /Tungsten Ore[^\n]*WO3 55%min[^\n]*\n+\s*([\d,]+(?:\.\d+)?)/i
        );
        if (match && match[1]) {
          return {
            descripcion: "Tungsten Ore - WO3 55%min (Extraído por patrón de texto)",
            valorCrudo: match[1],
          };
        }

        return null;
      });

      if (resultadoDom && resultadoDom.valorCrudo) {
        const valorLimpio = limpiarValorNumerico(resultadoDom.valorCrudo);
        if (valorLimpio !== null && valorLimpio > 1000) {
          precioWolframRMB = valorLimpio;
          console.log(
            `¡Dato capturado! "${resultadoDom.descripcion}" -> ${precioWolframRMB} RMB/tm`
          );
          break;
        }
      }

      const tituloPagina = await page.title().catch(() => "Desconocido");
      console.log(`Intento ${intento} sin éxito. Título: "${tituloPagina}"`);
    }

    if (precioWolframRMB === null) {
      throw new Error(
        "No se pudo extraer el precio de 'Tungsten Ore - WO3 55%min' tras 3 intentos."
      );
    }

    // Convertir de RMB/tm a USD/tm usando el tipo de cambio del día
    const tasaUsdCny = await obtenerTipoCambioUsdCny();
    const precioWolframUSD = Number((precioWolframRMB / tasaUsdCny).toFixed(2));

    console.log(
      `Conversión diaria: ${precioWolframRMB} RMB/tm ÷ ${tasaUsdCny} CNY/USD = ${precioWolframUSD} USD/tm`
    );

    // Actualizar únicamente 'leyMineral.woInt' en Firestore
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    await docRef.update({
      "leyMineral.woInt": precioWolframUSD,
    });

    console.log(
      `Documento ${docRef.id} actualizado con éxito -> leyMineral.woInt = ${precioWolframUSD} USD/tm`
    );
  } catch (error) {
    console.error("Error en el proceso de Asian Metal:", error);
    exitCode = 1;
  } finally {
    if (browser) await browser.close();
    process.exit(exitCode);
  }
}

actualizarWolframAsianMetal();
