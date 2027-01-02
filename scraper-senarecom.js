/**
 * ============================================================================
 * SCRAPER DE COTIZACIONES QUINCENALES (SENARECOM BOLIVIA) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.senarecom.gob.bo/ mediante Puppeteer Stealth y xvfb.
 *  2. Localizar dinámicamente la tabla que contiene "Mineral" y "$US" (sin
 *     depender de IDs o clases CSS que puedan cambiar).
 *  3. Si la tabla aún está vacía por cambio de quincena/feriado, terminar sin
 *     error (check verde) conservando los últimos valores en Firestore.
 *  4. Extraer: PLATA (ag), ORO (au), COBRE (cu), PLOMO (pb), ANTIMONIO (sb),
 *     ESTAÑO (sn), WOLFRAM (wo) y ZINC (zn).
 *  5. Convertir formato numérico boliviano ("53.964,50" -> 53964.5) y actualizar
 *     únicamente esos 8 campos dentro de `generalData` -> `leyMineral`.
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
const TARGET_URL = "https://www.senarecom.gob.bo/";

// Diccionario exacto: Nombre en SENARECOM -> Campo en Firestore
const MAPA_MINERALES_SENARECOM = {
  PLATA: "ag",
  ORO: "au",
  COBRE: "cu",
  PLOMO: "pb",
  ANTIMONIO: "sb",
  ESTAÑO: "sn",
  WOLFRAM: "wo",
  ZINC: "zn",
};

/**
 * Convierte números en formato boliviano ("53.964,50") a flotante estándar (53964.5)
 * @param {string} textoCrudo
 * @returns {number|null}
 */
function limpiarNumeroBoliviano(textoCrudo) {
  if (!textoCrudo) return null;
  const sinPuntosMiles = String(textoCrudo).replace(/\./g, "").trim();
  const conPuntoDecimal = sinPuntosMiles.replace(/,/g, ".");
  const numero = parseFloat(conPuntoDecimal);
  return isNaN(numero) ? null : numero;
}

/**
 * Intenta abrir el panel/botón de "COTIZACIONES" si está cerrado en pantalla
 * @param {import('puppeteer').Page} page
 */
async function abrirPanelCotizaciones(page) {
  try {
    await page.evaluate(() => {
      const elementos = Array.from(document.querySelectorAll("button, a, div, span"));
      const btnCot = elementos.find(
        (el) => (el.innerText || "").trim().toUpperCase() === "COTIZACIONES"
      );
      if (btnCot) btnCot.click();
    });
  } catch (e) {
    // Continuar normalmente si ya está desplegado
  }
}

async function actualizarCotizacionesSenarecom() {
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

    let resultadoTabla = null;

    // Hasta 3 intentos por si la carga AJAX de la tabla tarda unos segundos
    for (let intento = 1; intento <= 3; intento++) {
      if (resultadoTabla && resultadoTabla.filas.length > 0) break;

      console.log(`Intento ${intento}/3: Navegando a ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "networkidle2",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "networkidle2", timeout: 60000 });
      }

      await new Promise((r) => setTimeout(r, 5000));
      await abrirPanelCotizaciones(page);
      await new Promise((r) => setTimeout(r, 2000));

      // Buscar dinámicamente la tabla que contiene "Mineral" y "$US" sin depender de IDs o clases
      resultadoTabla = await page.evaluate(() => {
        const tablas = Array.from(document.querySelectorAll("table"));
        const tablaCotizaciones = tablas.find((t) => {
          const txt = t.innerText || "";
          return txt.includes("Mineral") && txt.includes("$US");
        });

        if (!tablaCotizaciones) {
          return { tablaEncontrada: false, filas: [] };
        }

        const trs = Array.from(tablaCotizaciones.querySelectorAll("tbody tr"));
        const filas = trs.map((tr) =>
          Array.from(tr.querySelectorAll("td, th")).map((td) =>
            td.innerText.replace(/\s+/g, " ").trim()
          )
        );

        return { tablaEncontrada: true, filas };
      });

      if (!resultadoTabla.tablaEncontrada) {
        console.log(`Intento ${intento}: No se detectó la tabla de cotizaciones aún.`);
      } else if (resultadoTabla.filas.length === 0) {
        console.log(`Intento ${intento}: Tabla detectada, pero sin filas cargadas aún.`);
      }
    }

    // Si la tabla existe pero está vacía (cambio de quincena / feriado sin publicación aún)
    if (resultadoTabla && resultadoTabla.tablaEncontrada && resultadoTabla.filas.length === 0) {
      console.log(
        "Aviso: La tabla de SENARECOM está publicada sin filas (cambio de quincena o feriado). Se mantienen los valores actuales en Firestore."
      );
      return; // Sale limpiamente con check verde (exitCode = 0)
    }

    if (!resultadoTabla || resultadoTabla.filas.length === 0) {
      throw new Error("No se pudo localizar la tabla de cotizaciones en SENARECOM tras 3 intentos.");
    }

    // Procesar filas y mapear los 8 minerales requeridos
    const mineralesMapeados = {};

    for (const celdas of resultadoTabla.filas) {
      if (celdas.length >= 3) {
        const nombreMineral = celdas[0].toUpperCase().trim();
        const valorTexto = celdas[2];
        const campoFirestore = MAPA_MINERALES_SENARECOM[nombreMineral];

        if (campoFirestore && mineralesMapeados[campoFirestore] === undefined) {
          const valorNumerico = limpiarNumeroBoliviano(valorTexto);
          if (valorNumerico !== null && valorNumerico > 0) {
            mineralesMapeados[campoFirestore] = valorNumerico;
          }
        }
      }
    }

    // Verificar que los 8 minerales estén completos
    const llavesEsperadas = Object.values(MAPA_MINERALES_SENARECOM);
    const faltantes = llavesEsperadas.filter(
      (k) => mineralesMapeados[k] === undefined
    );

    if (faltantes.length > 0) {
      console.log("Filas leídas de SENARECOM:", resultadoTabla.filas);
      throw new Error(
        `Faltaron minerales por mapear de SENARECOM: ${faltantes.join(", ")}`
      );
    }

    // Actualizar únicamente los 8 campos dentro de `leyMineral` en `generalData`
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error("No se encontró ningún documento en la colección 'generalData'.");
    }

    const docRef = snapshot.docs[0].ref;
    const actualizacionParcial = {};
    for (const [clave, valor] of Object.entries(mineralesMapeados)) {
      actualizacionParcial[`leyMineral.${clave}`] = Number(valor);
    }

    await docRef.update(actualizacionParcial);
    console.log(
      `Documento ${docRef.id} actualizado con éxito (SENARECOM):`,
      mineralesMapeados
    );
  } catch (error) {
    console.error("Error en el proceso de SENARECOM:", error);
    exitCode = 1;
  } finally {
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

actualizarCotizacionesSenarecom();
