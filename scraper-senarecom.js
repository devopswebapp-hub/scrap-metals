/**
 * ============================================================================
 * SCRAPER DE COTIZACIONES QUINCENALES (SENARECOM BOLIVIA) -> FIREBASE FIRESTORE
 * ============================================================================
 * Objetivo:
 *  1. Abrir https://www.senarecom.gob.bo/ mediante Puppeteer Stealth y xvfb.
 *  2. Localizar el contenedor #ventanaCotizaciones -> .table-container -> table.tabla-cot tbody.
 *  3. Extraer las 8 cotizaciones oficiales:
 *     - PLATA     -> ag (O.T.)
 *     - ORO       -> au (O.T.)
 *     - COBRE     -> cu (L.F.)
 *     - PLOMO     -> pb (L.F.)
 *     - ANTIMONIO -> sb (T.M.F.)
 *     - ESTAÑO    -> sn (L.F.)
 *     - WOLFRAM   -> wo (T.M.F.)
 *     - ZINC      -> zn (L.F.)
 *  4. Convertir el formato numérico boliviano ("53.964,50" -> 53964.5) a Number.
 *  5. Actualizar únicamente esos 8 campos dentro de `generalData` -> `leyMineral`
 *     sin afectar los campos internacionales (*Int) ni otros datos del documento.
 */

const admin = require("firebase-admin");
const puppeteer = require("puppeteer-extra");
const StealthPlugin = require("puppeteer-extra-plugin-stealth");

// Activamos el modo sigilo para evitar bloqueos de seguridad en portales gubernamentales
puppeteer.use(StealthPlugin());

// Inicializar Firebase Admin utilizando el secreto configurado en GitHub Actions
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

// URL oficial del Servicio Nacional de Registro y Control de la Comercialización de Minerales y Metales
const TARGET_URL = "https://www.senarecom.gob.bo/";

// Diccionario exacto: Nombre en la tabla de SENARECOM -> Campo en tu mapa `leyMineral`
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
 * Función auxiliar: Convierte números en formato boliviano/español a float estándar.
 * En SENARECOM el punto (.) separa miles y la coma (,) separa decimales.
 * Ejemplo: "53.964,50" -> "53964,50" -> "53964.50" -> 53964.5
 * @param {string} textoCrudo - Cadena extraída de la celda de cotización
 * @returns {number|null} - Valor numérico listo para Firestore o null si no es válido
 */
function limpiarNumeroBoliviano(textoCrudo) {
  if (!textoCrudo) return null;
  const sinPuntosMiles = String(textoCrudo).replace(/\./g, "").trim();
  const conPuntoDecimal = sinPuntosMiles.replace(/,/g, ".");
  const numero = parseFloat(conPuntoDecimal);
  return isNaN(numero) ? null : numero;
}

/**
 * Función auxiliar: Si el widget lateral #ventanaCotizaciones está colapsado,
 * intenta abrirlo haciendo clic en su pestaña antes de leer la tabla.
 * @param {import('puppeteer').Page} page - Instancia activa de la página
 */
async function asegurarVentanaCotizacionesVisible(page) {
  try {
    await page.evaluate(() => {
      const ventana = document.querySelector("#ventanaCotizaciones");
      if (ventana) {
        // Si tiene clase de cerrado o está oculto, buscamos el botón/pestaña que lo despliega
        const disparador =
          document.querySelector("[href='#ventanaCotizaciones']") ||
          document.querySelector(".btn-cotizaciones") ||
          ventana.querySelector("button, .titulo, h2");
        if (disparador && getComputedStyle(ventana).display === "none") {
          disparador.click();
        }
      }
    });
  } catch (e) {
    // Continuar si ya está visible en el DOM
  }
}

/**
 * Función principal: Navega a SENARECOM, extrae los 8 minerales de la tabla
 * y actualiza exclusivamente sus campos dentro de `leyMineral` en Firestore.
 */
async function actualizarCotizacionesSenarecom() {
  let browser;
  let exitCode = 0;

  try {
    // 1. Lanzar navegador en modo visual (requiere xvfb-run en Linux/GitHub Actions)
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

    let filasTabla = null;

    // 2. Sistema de hasta 3 intentos por si el servidor gubernamental tarda en responder
    for (let intento = 1; intento <= 3; intento++) {
      if (filasTabla && filasTabla.length > 0) break;

      console.log(`Intento ${intento}/3: Navegando a ${TARGET_URL} ...`);
      if (intento === 1) {
        await page.goto(TARGET_URL, {
          waitUntil: "domcontentloaded",
          timeout: 60000,
        });
      } else {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
      }

      // Esperamos 5 segundos a que cargue el DOM completo y el widget de cotizaciones
      await new Promise((r) => setTimeout(r, 5000));
      await asegurarVentanaCotizacionesVisible(page);

      // 3. Extraer todas las filas del tbody dentro de #ventanaCotizaciones .table-container table.tabla-cot
      filasTabla = await page.evaluate(() => {
        const selectorExacto =
          "#ventanaCotizaciones .table-container table.tabla-cot tbody tr";
        let trs = Array.from(document.querySelectorAll(selectorExacto));

        // Respaldo por si cambian ligeramente las clases internas pero mantienen #ventanaCotizaciones
        if (trs.length === 0) {
          trs = Array.from(
            document.querySelectorAll("#ventanaCotizaciones table tbody tr")
          );
        }

        return trs.map((tr) => {
          const celdas = Array.from(tr.querySelectorAll("td, th")).map((td) =>
            td.innerText.replace(/\s+/g, " ").trim()
          );
          return celdas;
        });
      });

      if (!filasTabla || filasTabla.length === 0) {
        const titulo = await page.title().catch(() => "Desconocido");
        console.log(
          `Intento ${intento} sin filas detectadas. Título actual: "${titulo}"`
        );
      }
    }

    if (!filasTabla || filasTabla.length === 0) {
      throw new Error(
        "No se encontraron filas dentro de '#ventanaCotizaciones .table-container table.tabla-cot tbody' tras 3 intentos."
      );
    }

    // 4. Procesar cada fila y mapear únicamente los 8 minerales requeridos
    const mineralesMapeados = {};

    for (const celdas of filasTabla) {
      // Estructura esperada en cada fila de SENARECOM:
      // celdas[0]: Nombre del mineral (ej. "ZINC", "ORO", "PLATA", "ANTIMONIO")
      // celdas[1]: Unidad (ej. "L.F.", "O.T.", "T.M.F.")
      // celdas[2]: Cotización $US (ej. "1,60", "3.713,56", "15.000,00")
      if (celdas.length >= 3) {
        const nombreMineral = celdas[0].toUpperCase().trim();
        const valorTexto = celdas[2];

        // Verificamos coincidencia exacta en nuestro diccionario (evita confundir "ORO" con "ORO DE MINERALES SULFUROSOS")
        const campoFirestore = MAPA_MINERALES_SENARECOM[nombreMineral];

        if (campoFirestore && mineralesMapeados[campoFirestore] === undefined) {
          const valorNumerico = limpiarNumeroBoliviano(valorTexto);
          if (valorNumerico !== null && valorNumerico > 0) {
            mineralesMapeados[campoFirestore] = valorNumerico;
          }
        }
      }
    }

    // 5. Validar que se hayan capturado los 8 minerales antes de escribir en Firebase
    const llavesEsperadas = Object.values(MAPA_MINERALES_SENARECOM);
    const faltantes = llavesEsperadas.filter(
      (k) => mineralesMapeados[k] === undefined
    );

    if (faltantes.length > 0) {
      console.log("Filas leídas de SENARECOM:", filasTabla);
      throw new Error(
        `Faltaron minerales por mapear de SENARECOM: ${faltantes.join(", ")}`
      );
    }

    // 6. Actualizar únicamente los 8 campos dentro de `leyMineral` en `generalData`
    const snapshot = await db.collection("generalData").limit(1).get();
    if (snapshot.empty) {
      throw new Error(
        "No se encontró ningún documento en la colección 'generalData'."
      );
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
    // 7. Cierre limpio del navegador antes de finalizar el proceso en GitHub Actions
    if (browser) {
      await browser.close();
    }
    process.exit(exitCode);
  }
}

// Ejecutar el scraper
actualizarCotizacionesSenarecom();
