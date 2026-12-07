import express from "express";
import dotenv from "dotenv";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { generateVoucher } from "./voucher.js";
import { supabase } from "./supabase.js";
import {
  registrarComprobanteEnReserva,
  confirmarPagoEnReserva,
  registrarVoucherGenerado,
  registrarVoucherEnviado,
  reclamarGeneracionVoucher,
  obtenerReservaPorFolio,
  registrarErrorVoucher,
  reclamarEnvioVoucher,
  registrarErrorEnvioVoucher
} from "./reservas.js";

dotenv.config();

const app = express();

app.use(express.json());

const PORT = process.env.PORT || 3000;
const clientState = new Map();
const processedMessages = new Set();
const processingMessages = new Set();
const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN;
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID;
const ADMIN_KEY = process.env.ADMIN_KEY;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FOLIO_FILE = path.join(__dirname, "folio.json");

function normalizePhone(phone) {
  let digits = String(phone ?? "").replace(/\D/g, "");

  // Si recibe 10 dígitos mexicanos, agrega el código de México.
  if (/^\d{10}$/.test(digits)) {
    digits = "52" + digits;
  }

  // Convierte el formato mexicano antiguo 521 al actual 52.
  if (digits.startsWith("521") && digits.length === 13) {
    digits = "52" + digits.slice(3);
  }

  // Acepta números internacionales de 8 a 15 dígitos.
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new Error("Número telefónico inválido.");
  }

  return digits;
}

function getNextFolio() {
  let lastFolio = 0;

  if (fs.existsSync(FOLIO_FILE)) {
    const data = JSON.parse(
      fs.readFileSync(FOLIO_FILE, "utf8")
    );

    lastFolio = data.lastFolio || 0;
  }

  const nextFolio = lastFolio + 1;

  fs.writeFileSync(
    FOLIO_FILE,
    JSON.stringify({ lastFolio: nextFolio }, null, 2)
  );

  return `CT-${String(nextFolio).padStart(4, "0")}`;
}

// ----------------------------------------------------
// PRUEBA DEL SERVIDOR
// ----------------------------------------------------

app.get("/", (req, res) => {
  res.send("CET Bot funcionando 🌴🐢");
});

app.get("/health", (req, res) => {
  res.status(200).json({
    status: "ok",
    service: "CET Bot"
  });
});
// --------------------------------------------------
// CONFIRMAR PAGO - ADMINISTRACIÓN
// --------------------------------------------------

app.post("/admin/confirm-payment", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    const folio = String(req.body?.folio || "").trim();

    // Verificar clave administrativa
    if (!ADMIN_KEY || !adminKey || adminKey !== ADMIN_KEY) {
      console.log("❌ Intento de acceso administrativo no autorizado");

      return res.status(401).json({
        ok: false,
        error: "No autorizado"
      });
    }

    // Validar folio
    if (!folio) {
      return res.status(400).json({
        ok: false,
        error: "Falta el folio"
      });
    }

    console.log(`🔎 Solicitud de confirmación para ${folio}`);

    // 1. Confirmar el pago.
    // Si ya estaba confirmado, permitir recuperar el voucher.
    let reservation;

    try {
      reservation = await confirmarPagoEnReserva(folio);
    } catch (confirmError) {
      const existingReservation = await obtenerReservaPorFolio(folio);

      if (existingReservation.estado_pago !== "confirmado") {
        throw confirmError;
      }

      reservation = existingReservation;

      console.log("ℹ️ El pago ya estaba confirmado:", folio);
    }

    console.log(`🟢 PAGO CONFIRMADO: ${reservation.folio}`);

    // 2. Generar o recuperar el voucher en Supabase
    let storagePath;

    try {
      storagePath = await generarYRegistrarVoucher(folio);

      // 3. Crear enlace temporal de descarga
      const downloadUrl = await obtenerUrlDescargaVoucher(storagePath);

      // Consultar el estado actualizado
      const currentReservation = await obtenerReservaPorFolio(folio);

      return res.json({
        ok: true,
        paymentConfirmed: true,
        message: "Pago confirmado. Voucher listo para descarga manual.",
        folio: reservation.folio,
        status: reservation.estado_pago,
        name: reservation.nombre_cliente,
        seller: "Cenotes Experience Tulum",
        phone: "56 6568 9052",
        date: reservation.fecha_visita,
        people: reservation.personas,
        experience: reservation.experiencia,
        total: reservation.total_mxn,
        deposit: reservation.anticipo_mxn,
        balance: reservation.saldo_mxn,
        comprobante: reservation.comprobante,
        voucherStatus: currentReservation.voucher_estado,
        deliveryMode: "manual",
        downloadUrl,
        downloadExpiresIn: 300
      });

    } catch (voucherError) {
      console.error(
        "⚠️ Pago confirmado, pero hubo un problema con el voucher:",
        voucherError
      );

      let currentReservation = null;

      try {
        currentReservation = await obtenerReservaPorFolio(folio);
      } catch (readError) {
        console.error(
          "❌ No se pudo consultar el estado del voucher:",
          readError
        );
      }

      return res.status(202).json({
        ok: true,
        paymentConfirmed: true,
        message: "Pago confirmado. El voucher requiere revisión.",
        folio: reservation.folio,
        status: reservation.estado_pago,
        voucherStatus:
          currentReservation?.voucher_estado || "requiere_revision",
        voucherError: voucherError.message
      });
    }

  } catch (error) {
    console.error("❌ Error confirmando pago:", error);

    if (error.message?.includes("No se encontró una reserva")) {
      return res.status(409).json({
        ok: false,
        error: error.message
      });
    }

    return res.status(500).json({
      ok: false,
      error: "Error interno del servidor"
    });
  }
});


// ----------------------------------------------------
// VERIFICACIÓN DEL WEBHOOK DE META
// ----------------------------------------------------

app.get("/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const receivedToken = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  console.log("🔎 Intento de verificación:");
  console.log({
    mode: mode,
    receivedTokenLength: receivedToken?.length || 0,
    expectedTokenLength: VERIFY_TOKEN?.length || 0,
    tokenMatch: receivedToken === VERIFY_TOKEN,
    challengePresent: Boolean(challenge)
  });

  if (
    mode === "subscribe" &&
    receivedToken === VERIFY_TOKEN &&
    challenge
  ) {
    console.log("✅ Webhook verificado por Meta");
    return res.status(200).send(challenge);
  }

  console.log("❌ Falló la verificación del webhook");
  return res.sendStatus(403);
});

app.post("/webhook", async (req, res) => {

console.log("📩 POST WEBHOOK RECIBIDO DESDE META");

  // Respondemos rápido a Meta para evitar reintentos.
  res.sendStatus(200);

  let messageId = null;
  let ownsProcessingLock = false;
  let processingCompleted = false;

  try {
    const body = req.body;

    const message = body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
    messageId = message?.id || null;

if (!message) {
  return;
}

if (processedMessages.has(message.id)) {
  console.log("🔁 Mensaje ya procesado, ignorado:", message.id);
  return;
}

if (processingMessages.has(message.id)) {
  console.log("⏳ Mensaje actualmente en proceso:", message.id);
  return;
}

processingMessages.add(message.id);
ownsProcessingLock = true;
console.log("📞 Número recibido desde Meta:", message.from);

let from = normalizePhone(message.from);

    const rawText = message?.text?.body?.trim();
const text = rawText?.toLowerCase();
const messageType = message?.type;

// 📎 RECEPCIÓN DE COMPROBANTE DE PAGO
if (messageType === "image" || messageType === "document") {

  const state = clientState.get(from);

  console.log("📎 Comprobante recibido");
  console.log("📄 Tipo:", messageType);
  console.log("🆔 Media ID:", message[messageType]?.id);
  console.log("📋 Estado del cliente:", state || {});

  // --------------------------------------------------
  // VERIFICAR QUE EXISTA UNA RESERVA PENDIENTE
  // --------------------------------------------------

  if (state?.folio && state?.status === "PENDING_DEPOSIT") {

    const mediaId = message[messageType]?.id;

    if (!mediaId) {
      console.error("❌ No se encontró Media ID en el mensaje.");
      return;
    }

    console.log(`💰 Comprobante asociado al folio ${state.folio}`);

    // --------------------------------------------------
    // DETERMINAR EXTENSIÓN DEL ARCHIVO
    // --------------------------------------------------

    let extension = "jpg";

    if (messageType === "document") {

      const originalFilename =
        message.document?.filename || "";

      const originalExtension =
        path.extname(originalFilename).replace(".", "").toLowerCase();

      if (originalExtension) {
        extension = originalExtension;
      }

    } else {

      const mimeType =
        message.image?.mime_type || "image/jpeg";

      const mimeExtension =
        mimeType.split("/")[1];

      if (mimeExtension) {
        extension = mimeExtension === "jpeg"
          ? "jpg"
          : mimeExtension;
      }
    }

    // --------------------------------------------------
    // NOMBRE DEL ARCHIVO
    // --------------------------------------------------

    const filename =
      `${state.folio}-comprobante.${extension}`;

    const outputPath =
      path.join(__dirname, "comprobantes", filename);

    console.log("📁 Archivo destino:", outputPath);

    // --------------------------------------------------
    // DESCARGAR COMPROBANTE DESDE WHATSAPP
    // --------------------------------------------------

    const downloadedFile =
      await downloadWhatsAppMedia(
        mediaId,
        outputPath
      );

    if (!downloadedFile) {

      await sendWhatsAppMessage(
        from,
        "⚠️ Recibimos tu comprobante, pero tuvimos un problema al descargarlo.\n\n" +
        "Por favor, vuelve a enviarlo. 😊"
      );

      processingCompleted = true;
      return;
    }

   
    // --------------------------------------------------
    // SUBIR COMPROBANTE Y REGISTRARLO EN SUPABASE
    // --------------------------------------------------

    let storagePath = null;

    try {
      storagePath = await uploadComprobanteToSupabase(
        state.folio,
        mediaId,
        downloadedFile.buffer,
        downloadedFile.mimeType
      );

      await registrarComprobanteEnReserva(
        state.folio,
        from,
        storagePath
      );

      console.log("✅ Comprobante registrado en Supabase");
      console.log("📋 Folio:", state.folio);
      console.log("📁 Ruta privada:", storagePath);

         } catch (error) {

      console.error(
        "❌ Error procesando comprobante:",
        error
      );

      // Si Storage recibió el archivo pero falló
      // la actualización de la reserva, eliminarlo.
      if (storagePath) {
        const { error: cleanupError } = await supabase.storage
          .from("cet-documentos")
          .remove([storagePath]);

        if (cleanupError) {
          console.error(
            "❌ No se pudo limpiar el archivo:",
            cleanupError
          );
        }
      }

      await sendWhatsAppMessage(
        from,
        "⚠️ No pudimos registrar tu comprobante correctamente.\n\n" +
        "Nuestro equipo revisará el inconveniente. Por favor, no realices otro depósito."
      );

      processingCompleted = true;
      return;
    }

    // Limpiar la copia local después del registro exitoso.
    if (fs.existsSync(downloadedFile.path)) {
      fs.unlinkSync(downloadedFile.path);
    }

    // Actualizar estado en memoria después de confirmar Supabase.
    state.status = "RECEIPT_RECEIVED";
    state.comprobante = storagePath;

    console.log("🟡 Estado actualizado: RECEIPT_RECEIVED");
    console.log("📎 Comprobante:", storagePath);

    // --------------------------------------------------
    // CONFIRMAR RECEPCIÓN AL CLIENTE
    // --------------------------------------------------

    await sendWhatsAppMessage(
      from,
      `📎 ¡Comprobante recibido correctamente! ✅\n\n` +
      `📋 Folio: ${state.folio}\n` +
      `👤 Nombre: ${state.name || ""}\n\n` +
      `💰 Hemos recibido tu comprobante de pago.\n` +
      `Nuestro equipo lo revisará y, una vez confirmado tu depósito, te enviaremos tu voucher de reserva. 🌴🐢`
    );

    processingCompleted = true;
    return;
  }

  // --------------------------------------------------
  // SI NO EXISTE UNA RESERVA PENDIENTE
  // --------------------------------------------------

  await sendWhatsAppMessage(
    from,
    "📎 Recibimos tu archivo.\n\n" +
    "Para poder asociarlo correctamente a una reserva, primero necesitamos tener tu folio de reserva. 😊"
  );

  processingCompleted = true;
  return;
}

if (!text) {
  processingCompleted = true;
  return;
}


    console.log(`📱 Cliente: ${from}`);
    console.log(`💬 Mensaje: ${text}`);
    if (!clientState.has(from)) {
  clientState.set(from, {});
}
if (
  text.includes("experiencia básico") ||
  text.includes("experiencia basico") ||
  text.includes("experiencia básica") ||
  text.includes("experiencia basica")
) {
  clientState.get(from).experience = "BASIC";
  clientState.get(from).location = "CASA TORTUGA";
  clientState.get(from).language = "ES";
  clientState.get(from).step = "EXPERIENCE_SELECTED";

  console.log("🐢 Experiencia detectada: BASIC - CASA TORTUGA");
  console.log("🇲🇽 Idioma detectado: ESPAÑOL");
}

if (
  !text.includes("experiencia básico") &&
  !text.includes("experiencia basico") &&
  !text.includes("experiencia básica") &&
  !text.includes("experiencia basica") &&
  (
    text.includes("basic experience") ||
    (text.includes("basic") && text.includes("casa tortuga"))
  )
) {
  clientState.get(from).experience = "BASIC";
  clientState.get(from).location = "CASA TORTUGA";
  clientState.get(from).language = "EN";
  clientState.get(from).step = "EXPERIENCE_SELECTED";

  console.log("🐢 Experience detected: BASIC - CASA TORTUGA");
  console.log("🇺🇸 Language detected: ENGLISH");
}
  console.log("🧠 Estado actual:", clientState.get(from));

    const reply = await getReply(text, from, rawText);

    await sendWhatsAppMessage(from, reply);
    processingCompleted = true;

  } catch (error) {

    console.error(
      "❌ Error procesando webhook:",
      error
    );

  } finally {

    if (ownsProcessingLock) {
      processingMessages.delete(messageId);

      if (processingCompleted) {
        processedMessages.add(messageId);

        if (processedMessages.size > 5000) {
          const oldestMessageId =
            processedMessages.values().next().value;

          processedMessages.delete(oldestMessageId);
        }

        console.log("✅ Mensaje procesado:", messageId);

      } else {
        console.error(
          "⚠️ Mensaje liberado sin marcar como procesado:",
          messageId
        );
      }
    }

  }
});

// ----------------------------------------------------
// LÓGICA INICIAL DEL BOT
// ----------------------------------------------------

async function getReply(text, from, rawText) {

  const state = clientState.get(from) || {};
  const selectedExperience = state.experience;
  const selectedLocation = state.location;
// Experiencia seleccionada desde la página web
if (
  state.step === "EXPERIENCE_SELECTED" &&
  selectedExperience === "BASIC" &&
  selectedLocation === "CASA TORTUGA"
) {

  clientState.get(from).step = "NAME";

  if (state.language === "EN") {

    return `🐢 BASIC — CASA TORTUGA

✅ Guided tour through 4 cenotes
🌊 2 open cenotes + 2 cave cenotes
🦺 Life jacket
👨‍🏫 Certified guide

🏷️ Box office price: $650 MXN
🔥 SPECIAL PRICE: $350 MXN per person
💳 A $100 MXN deposit per person is required.

To continue with your reservation, please send us:

👤 Full name
👥 Number of guests
📅 Visit date`;

  }

  return `🐢 BASIC — CASA TORTUGA

✅ Recorrido guiado por 4 cenotes
🌊 2 abiertos + 2 tipo cueva
🦺 Chaleco salvavidas
👨‍🏫 Guía certificado

🏷️ Precio normal en taquilla: $650 MXN
🔥 PRECIO ESPECIAL: $350 MXN por persona
💳 Realizando un depósito de $100 MXN por persona.

Para continuar con tu reserva, envíanos:
👤 Nombre y apellido
👥 Número de personas
📅 Fecha de visita`;
}
// Capturar nombre y detectar datos completos
if (state.step === "NAME") {

  const combinedData = rawText.match(
    /^(.+?),\s*(\d+)\s*(?:personas?|pax)?\s*,\s*(.+)$/i
  );

  if (combinedData) {

    const name = combinedData[1].trim();
    const people = parseInt(combinedData[2], 10);
    const date = combinedData[3].trim();

    if (people < 1) {
      return `Por favor, indícanos un número válido de personas. 👥`;
    }

 clientState.get(from).name = name;
 clientState.get(from).people = people;
 clientState.get(from).date = date;

clientState.get(from).step = "CONFIRMATION";

const deposit = people * 100;
const total = people * 350;
const balance = total - deposit;

clientState.get(from).total = total;
clientState.get(from).balance = balance;
clientState.get(from).deposit = deposit;

if (state.language === "EN") {
  return `📋 Reservation summary:

👤 ${name}
👥 ${people} guests
📅 ${date}

💰 Total: $${total} MXN

💵 Required deposit: $${deposit} MXN

🏦 Balance at ticket office: $${balance} MXN

Would you like to continue with your reservation? ✅

✅ YES — Confirm reservation
❌ NO — Cancel reservation`;
}

return `📋 Resumen de tu reserva:

👤 ${name}
👥 ${people} personas
📅 ${date}

💰 Total: $${total} MXN

💵 Depósito requerido: $${deposit} MXN

🏦 Saldo en taquilla: $${balance} MXN

¿Deseas continuar con tu reserva? ✅

✅ SÍ — Confirmar reserva
❌ NO — Cancelar`;
}
// Si solamente envía el nombre, continúa con el flujo normal
clientState.get(from).name = rawText;
clientState.get(from).step = "NUMBER_OF_PEOPLE";

return `¡Gracias, ${rawText}! 😊

¿Cuántas personas serán para tu visita? 👥`;
}
    // Capturar número de personas
  if (state.step === "NUMBER_OF_PEOPLE") {
    const people = parseInt(rawText, 10);

    if (isNaN(people) || people < 1) {
      return `Por favor, indícanos un número válido de personas. 👥`;
    }

    clientState.get(from).people = people;
    clientState.get(from).step = "DATE";

    return `¡Perfecto! Serán ${people} persona${people > 1 ? "s" : ""}. 👥

📅 ¿Cuál es la fecha en la que deseas visitar Casa Tortuga?`;
  }
      // Capturar fecha
  if (state.step === "DATE") {
    clientState.get(from).date = rawText;
    clientState.get(from).step = "CONFIRMATION";

    return `📅 Fecha de visita: ${rawText}

👤 ${clientState.get(from).name}
👥 ${clientState.get(from).people} personas

¿Deseas continuar con tu reserva? ✅`;
  }
    // Confirmar reserva
if (state.step === "CONFIRMATION") {

  if (
    text === "sí" ||
    text === "si" ||
    text === "yes"
  ) {

const reservation = clientState.get(from);

if (!reservation) {
  return "No encontramos los datos de tu reserva. Por favor, inicia nuevamente tu solicitud.";
}

if (reservation.status === "PROCESSING") {
  return "Estamos registrando tu reserva. Por favor, espera un momento antes de enviar otra confirmación. ⏳";
}

if (reservation.status === "PENDING_DEPOSIT" && reservation.folio) {
  return `Tu reserva ya fue registrada. ✅

🆔 Folio: ${reservation.folio}

Por favor, envíanos tu comprobante de depósito.`;
}

// Bloquear nuevas confirmaciones mientras se registra
reservation.status = "PROCESSING";

const people = reservation.people;
const deposit = people * 100;
const total = people * 350;
const balance = total - deposit;

reservation.total = total;
reservation.deposit = deposit;
reservation.balance = balance;

// Guardar la reserva y generar el folio central en Supabase
let data;
let error;

try {
  const result = await supabase.rpc("crear_reserva_cet", {
    p_canal: "whatsapp",
    p_nombre_cliente: reservation.name,
    p_personas: people,
    p_fecha_visita: reservation.date,
    p_experiencia: `${reservation.location} - ${reservation.experience}`,
    p_total_mxn: total,
    p_anticipo_mxn: deposit,
    p_saldo_mxn: balance,
    p_estado_pago: "pendiente",
    p_telefono_whatsapp: from
  });

  data = result.data;
  error = result.error;

} catch (rpcError) {
  reservation.status = "CONFIRMATION";
  reservation.step = "CONFIRMATION";

  console.error("Error de conexión con Supabase:", rpcError);

  return "No pudimos conectar con el sistema de reservas. Por favor, inténtalo nuevamente en unos minutos.";
}

if (error) {
  reservation.status = "CONFIRMATION";
  reservation.step = "CONFIRMATION";

  console.error("Error al guardar reserva en Supabase:", error.message);

  return "No pudimos registrar tu reserva en este momento. Por favor, inténtalo de nuevo en unos minutos.";
}

const savedReservation = Array.isArray(data) ? data[0] : data;

if (!savedReservation?.folio_generado) {
  reservation.status = "CONFIRMATION";
  reservation.step = "CONFIRMATION";

  console.error("Supabase no devolvió el folio:", data);

  return "No pudimos confirmar el registro de tu reserva. Por favor, inténtalo de nuevo.";
}

const folio = savedReservation.folio_generado;
reservation.folio = folio;
reservation.reservaId = savedReservation.reserva_id;
reservation.step = "PENDING_DEPOSIT";
reservation.status = "PENDING_DEPOSIT";

    if (state.language === "EN") {
  return `🎉 Excellent!

Your reservation request has been received. 🌴🐢

🆔 Folio: ${folio}

👤 ${clientState.get(from).name}
👥 ${clientState.get(from).people} guests
📅 ${clientState.get(from).date}

💰 Total: $${total} MXN

💵 Deposit required: $${deposit} MXN

🏦 Balance at ticket office: $${balance} MXN

🏦 Please make your deposit to:

Account: 646180401611293422
Bank: STP
Account holder: Gabriel Victorio

📲 Send us your payment receipt for verification.

🎟️ Once your deposit is confirmed, we will send your voucher.

💦 The remaining balance is paid at the ticket office.

Thank you for choosing Cenotes Experience Tulum! 🌴`;
}

return `🎉 ¡Excelente!

Hemos recibido tu solicitud de reserva. 🌴🐢

🆔 Folio: ${folio}

👤 ${clientState.get(from).name}
👥 ${clientState.get(from).people} personas
📅 ${clientState.get(from).date}

💰 Total: $${total} MXN

💵 Depósito requerido: $${deposit} MXN

🏦 Saldo en taquilla: $${balance} MXN

🏦 Realiza tu depósito a los siguientes datos:

Cuenta: 646180401611293422
Banco: STP
Titular: Gabriel Victorio

📲 Envíanos tu comprobante de pago para verificarlo.

🎟️ Una vez confirmado tu depósito, te enviaremos tu voucher.

💦 El saldo restante se liquida directamente en taquilla.

¡Gracias por elegir Cenotes Experience Tulum! 🌴`;

}
  if (text === "no") {

    clientState.get(from).step = "CANCELLED";

    if (state.language === "EN") {
      return `👍 No problem.

Your reservation request has been cancelled.`;
    }

    return `👍 No hay problema.

Tu solicitud de reserva ha sido cancelada.`;
  }

  if (state.language === "EN") {
    return `Please reply:

✅ YES — Confirm reservation

❌ NO — Cancel reservation`;
  }

  return `Por favor responde:

✅ SÍ — Confirmar reserva

❌ NO — Cancelar`;
}

  if (
    text === "english" ||
    text === "ingles" ||
    text === "inglés"
  ) {

    return `🌴 Hello! 😊

Thank you for contacting Cenotes Experience Tulum — CET.

We'll be happy to help you with your visit! 🐢💦

Please send us:

👤 Full name
👥 Number of guests
📅 Date of your visit

After that, we'll help you choose your experience.

🎥 Watch our experience:
https://cenotexperince.github.io/CTE-Web/video.html`;
  }

  // Idioma español

  if (
    text === "español" ||
    text === "espanol" ||
    text === "spanish"
  ) {
        if (
      selectedExperience === "BASIC" &&
      selectedLocation === "CASA TORTUGA"
    ) {
       clientState.get(from).step = "EXPERIENCE_SELECTED";

            return `🇲🇽 ¡Perfecto! Continuaremos en español. 😊

🐢 Vemos que estás interesado en la Experiencia Básico de Casa Tortuga.

Con gusto te ayudaremos a continuar con tu reserva. 🌴💦

Por favor indícanos:

👤 Nombre y apellido
👥 Número de personas
📅 Fecha de visita`;
    }
  state.language = "ES";

return `🇲🇽 ¡Perfecto! Continuaremos en español. 😊

🌴 Estas son nuestras experiencias en Casa Tortuga:

1️⃣ Básico
2️⃣ Silver
3️⃣ Gold

🐢 Escribe el nombre o número de la experiencia que te interesa y te compartimos sus precios y detalles. 💦`;
  }

    // BASIC

  if (
    text === "1" ||
    text === "basic" ||
    text === "basico" ||
    text === "básico"
  ) {

    // Guardar el estado de la reserva
    state.experience = "BASIC";
    state.location = "CASA TORTUGA";
    state.language = state.language || "ES";
    state.step = "NAME";

    if (state.language === "EN") {

      return `🐢 BASIC — CASA TORTUGA

✅ Guided tour through 4 cenotes
🌊 2 open cenotes + 2 cave cenotes
🦺 Life jacket
👨‍🏫 Certified guide

🏷️ Box office price: $650 MXN
🔥 SPECIAL PRICE: $350 MXN per person

To continue with your reservation, please send us:

👤 Full name
👥 Number of guests
📅 Visit date`;
    }

    return `🐢 BASIC — CASA TORTUGA

✅ Recorrido guiado por 4 cenotes
🌊 2 abiertos + 2 tipo cueva
🦺 Chaleco salvavidas
👨‍🏫 Guía certificado

🏷️ Precio normal en taquilla: $650 MXN
🔥 PRECIO ESPECIAL: $350 MXN por persona

Para continuar con tu reserva, envíanos:

👤 Nombre y apellido
👥 Número de personas
📅 Fecha de visita`;
  }

  // SILVER

  if (
    text === "2" ||
    text === "silver"
  ) {

    return `✨ SILVER — CASA TORTUGA

✅ Recorrido por cenotes
🦺 Chaleco salvavidas
👨‍🏫 Guía certificado
🛶 Kayak
🌮 Buffet de tacos

💰 $1,200 MXN por persona`;
  }

  // GOLD

  if (
    text === "3" ||
    text === "gold"
  ) {

    return `⭐ GOLD — CASA TORTUGA

✅ Recorrido por cenotes
🦺 Chaleco salvavidas
👨‍🏫 Guía certificado
🛶 Kayak
🌮 Buffet de tacos
🧗 Tirolesa

💰 $1,500 MXN por persona`;
  }

  // Respuesta general

  return `🌴 CET — Cenotes Experience Tulum

Selecciona tu idioma:

🇲🇽 Escribe ESPAÑOL
🇺🇸 Type ENGLISH

Para Casa Tortuga también puedes responder:

1️⃣ Basic
2️⃣ Silver
3️⃣ Gold`;
}

// ----------------------------------------------------
// ENVIAR RESPUESTAS A WHATSAPP
// ----------------------------------------------------

async function sendWhatsAppMessage(to, message) {

  const url =
    `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`;

  const response = await fetch(url, {
    method: "POST",

    headers: {
      "Authorization":
        `Bearer ${WHATSAPP_TOKEN}`,

      "Content-Type":
        "application/json"
    },

    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: to,

      type: "text",

      text: {
        preview_url: true,
        body: message
      }
    })
  });

  const data = await response.json();

  if (!response.ok) {
    console.error(
      "❌ Error enviando mensaje:",
      data
    );
    return;
  }

  console.log(
    "✅ Mensaje enviado:",
    data
  );
}
// ----------------------------------------------------
// ENVIAR DOCUMENTO PDF A WHATSAPP
// ----------------------------------------------------
async function downloadWhatsAppMedia(mediaId, outputPath) {
  try {
    console.log("⬇️ Obteniendo información del archivo...");
    console.log("🆔 Media ID:", mediaId);

    // 1. Obtener la URL temporal del archivo
    const mediaResponse = await fetch(
      `https://graph.facebook.com/v25.0/${mediaId}`,
      {
        headers: {
          "Authorization": `Bearer ${WHATSAPP_TOKEN}`
        }
      }
    );

    const mediaData = await mediaResponse.json();

    if (!mediaResponse.ok) {
      console.error("❌ Error obteniendo media:", mediaData);
      return null;
    }

    const mediaUrl = mediaData.url;
    const mimeType = mediaData.mime_type;

    console.log("🔗 URL de media obtenida");
    console.log("📄 Tipo:", mimeType);

    // 2. Descargar el archivo real
    const fileResponse = await fetch(mediaUrl, {
      headers: {
        "Authorization": `Bearer ${WHATSAPP_TOKEN}`
      }
    });

    if (!fileResponse.ok) {
      console.error(
        "❌ Error descargando archivo:",
        fileResponse.status,
        await fileResponse.text()
      );
      return null;
    }

    // 3. Convertir la respuesta en buffer
    const arrayBuffer = await fileResponse.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // 4. Crear carpeta si no existe
    const directory = path.dirname(outputPath);

    if (!fs.existsSync(directory)) {
      fs.mkdirSync(directory, { recursive: true });
    }

    // 5. Guardar archivo
    fs.writeFileSync(outputPath, buffer);

    console.log("✅ Archivo guardado:", outputPath);
    console.log("📦 Tamaño:", buffer.length, "bytes");

   return {
  path: outputPath,
  mimeType,
  size: buffer.length,
  buffer
};

  } catch (error) {
    console.error("❌ Error descargando media:", error);
    return null;
  }
}


async function uploadVoucherToSupabase(folio, filePath) {
  const buffer = fs.readFileSync(filePath);

  if (!buffer.length) {
    throw new Error("El voucher PDF está vacío.");
  }

  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error("El voucher supera los 10 MB.");
  }

  const bucket = supabase.storage.from("cet-documentos");
  const filename = `voucher-${folio}.pdf`;
  const storagePath = `${folio}/${filename}`;

  // Buscar primero si el voucher ya existe.
  const { data: files, error: listError } = await bucket.list(
    folio,
    { search: filename }
  );

  if (listError) {
    throw listError;
  }



  const existingFile = (files || []).find(
    file => file.name === filename
  );

  if (existingFile) {
    console.log("♻️ Voucher existente recuperado:", storagePath);
    return storagePath;
  }

  // Intentar subir el documento.
  const { data, error } = await bucket.upload(
    storagePath,
    buffer,
    {
      contentType: "application/pdf",
      upsert: false
    }
  );

  if (error) {
    // Si la respuesta de carga falló, comprobar si
    // Storage alcanzó a guardar el documento.
    const { data: retryFiles, error: retryError } =
      await bucket.list(folio, { search: filename });

    if (retryError) {
      throw error;
    }

    const recoveredFile = (retryFiles || []).find(
      file => file.name === filename
    );

    if (recoveredFile) {
      console.log("♻️ Se recuperó la carga del voucher:", storagePath);
      return storagePath;
    }

    throw error;
  }

  console.log("🎟️ Voucher almacenado:", data.path);

  return data.path;
}

async function uploadComprobanteToSupabase(
  folio,
  mediaId,
  buffer,
  mimeType
) {
  // 1. Validar los datos recibidos.
  if (
    !folio ||
    !/^[A-Za-z0-9_-]+$/.test(folio) ||
    !mediaId ||
    !/^[A-Za-z0-9_-]+$/.test(String(mediaId)) ||
    !Buffer.isBuffer(buffer)
  ) {
    throw new Error("Datos incompletos o inválidos para guardar el comprobante.");
  }

  // 2. Validar tamaño.
  if (!buffer.length) {
    throw new Error("El comprobante está vacío.");
  }

  if (buffer.length > 10 * 1024 * 1024) {
    throw new Error("El comprobante supera los 10 MB.");
  }

  // 3. Validar el tipo MIME y el contenido real.
  const signatures = {
    "image/jpeg": {
      extension: "jpg",
      valid: buffer.length >= 3 &&
        buffer[0] === 0xFF &&
        buffer[1] === 0xD8 &&
        buffer[2] === 0xFF
    },
    "image/png": {
      extension: "png",
      valid: buffer.length >= 8 &&
        buffer.subarray(0, 8).equals(
          Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        )
    },
    "application/pdf": {
      extension: "pdf",
      valid: buffer.length >= 5 &&
        buffer.subarray(0, 5).toString() === "%PDF-"
    }
  };

  const format = signatures[mimeType];

  if (!format || !format.valid) {
    throw new Error(
      "El formato declarado no coincide con el contenido del archivo."
    );
  }

  // 4. Preparar almacenamiento privado.
  const bucket = supabase.storage.from("cet-documentos");

  const filename = `comprobante-${mediaId}.${format.extension}`;
  const storagePath = `${folio}/${filename}`;

  // 5. Subir sin sobrescribir archivos anteriores.
  const { data, error } = await bucket.upload(
    storagePath,
    buffer,
    {
      contentType: mimeType,
      upsert: false
    }
  );

  if (error) {
    throw error;
  }

  console.log("📎 Comprobante almacenado:", data.path);

  return data.path;
}

async function descargarVoucherDeSupabase(
  storagePath,
  outputPath
) {
  if (!storagePath) {
    throw new Error("No existe la ruta del voucher en Storage.");
  }

  const { data, error } = await supabase.storage
    .from("cet-documentos")
    .download(storagePath);

  if (error) {
    throw error;
  }

  if (!data) {
    throw new Error("No se pudo descargar el voucher.");
  }

  const buffer = Buffer.from(
    await data.arrayBuffer()
  );

  if (
    !buffer.length ||
    buffer.subarray(0, 5).toString() !== "%PDF-"
  ) {
    throw new Error("El archivo recuperado no es un PDF válido.");
  }

  fs.writeFileSync(outputPath, buffer);

  console.log("📥 Voucher recuperado de Storage:", storagePath);

  return outputPath;
}
async function obtenerUrlDescargaVoucher(storagePath) {
  if (!storagePath) {
    throw new Error("No existe la ruta del voucher.");
  }

  const { data, error } = await supabase.storage
    .from("cet-documentos")
    .createSignedUrl(storagePath, 300);

  if (error) {
    throw error;
  }

  if (!data?.signedUrl) {
    throw new Error("No se pudo crear el enlace de descarga.");
  }

  return data.signedUrl;
}
async function generarYRegistrarVoucher(folio) {
  let filePath = null;
  let generacionReclamada = false;
  let storagePath = null;

  try {
    const reservation = await obtenerReservaPorFolio(folio);

    if (reservation.estado_pago !== "confirmado") {
      throw new Error("El pago de la reserva no está confirmado.");
    }

    // Si ya existe un voucher registrado, no generar otro.
    if (reservation.voucher_path) {
      console.log("🎟️ El voucher ya existe:", folio);
      return reservation.voucher_path;
    }

    const reclamada = await reclamarGeneracionVoucher(folio);

    if (!reclamada) {
      throw new Error(
        "La generación del voucher no está disponible."
      );
    }

    generacionReclamada = true;

    const people = Number(reservation.personas);

    if (!Number.isInteger(people) || people < 1) {
      throw new Error("Número de personas inválido.");
    }

    const total = Number(reservation.total_mxn);
    const deposit = Number(reservation.anticipo_mxn);
    const balance = Number(reservation.saldo_mxn);

    if (
      !Number.isFinite(total) ||
      !Number.isFinite(deposit) ||
      !Number.isFinite(balance)
    ) {
      throw new Error("Los importes de la reserva no son válidos.");
    }

    const partes = String(
      reservation.experiencia || ""
    ).split(" - ");

    const location = partes[0]?.trim() || "";
    const experience = partes.slice(1).join(" - ").trim();

    if (!location || !experience) {
      throw new Error(
        "La ubicación o experiencia no son válidas."
      );
    }

    const outputPath = path.join(
      __dirname,
      "comprobantes",
      `voucher-${folio}.pdf`
    );

    filePath = outputPath;

    await generateVoucher({
      folio: reservation.folio,
      location,
      activity: experience === "BASIC"
        ? "Experiencia Básica"
        : experience,
      seller: "Cenotes Experience Tulum",
      phone: "56 6568 9052",  
      name: reservation.nombre_cliente,
      date: reservation.fecha_visita,
      people,
      price: total / people,
      total,
      deposit,
      balance
    }, outputPath);

    storagePath = await uploadVoucherToSupabase(
      folio,
      outputPath
    );

    await registrarVoucherGenerado(folio, storagePath);

    console.log(
      "✅ Voucher generado y registrado:",
      folio
    );

    return storagePath;

  } catch (error) {
    console.error(
      "❌ Error generando voucher:",
      error
    );

    // Si el archivo ya llegó a Storage, intentamos
    // registrar nuevamente su ruta en Supabase.
    if (storagePath) {
      try {
        await registrarVoucherGenerado(
          folio,
          storagePath
        );

        console.log(
          "✅ Se recuperó el registro del voucher:",
          folio
        );

        return storagePath;

      } catch (registroError) {
        console.error(
          "🚨 El PDF está en Storage, pero no se pudo registrar:",
          registroError
        );
      }

    } else if (generacionReclamada) {
      // Solo registrar error cuando reclamamos la generación
      // y todavía no tenemos un archivo almacenado.
      try {
        await registrarErrorVoucher(
          folio,
          error.message
        );

      } catch (registroError) {
        console.error(
          "❌ No se pudo registrar el error del voucher:",
          registroError
        );
      }
    }

    throw error;

  } finally {
    // La limpieza local nunca debe alterar el estado de la reserva.
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (cleanupError) {
        console.error(
          "⚠️ No se pudo eliminar el PDF local:",
          cleanupError
        );
      }
    }
  }
}


async function sendWhatsAppDocument(to, filePath, filename) {
  const fileBuffer = fs.readFileSync(filePath);

  if (!fileBuffer.length) {
    throw new Error("El voucher PDF está vacío.");
  }

  const formData = new FormData();

  formData.append("messaging_product", "whatsapp");

  formData.append(
    "file",
    new Blob([fileBuffer], {
      type: "application/pdf"
    }),
    filename
  );

  // Subir PDF a Meta
  const uploadResponse = await fetch(
    `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/media`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`
      },
      body: formData
    }
  );

  const uploadData = await uploadResponse.json();

  if (!uploadResponse.ok || !uploadData.id) {
    throw new Error(
      `Error subiendo voucher a Meta: ${JSON.stringify(uploadData)}`
    );
  }

  const mediaId = uploadData.id;

  console.log("✅ Voucher subido a WhatsApp:", mediaId);

  // Enviar PDF al cliente
  const sendResponse = await fetch(
    `https://graph.facebook.com/v25.0/${PHONE_NUMBER_ID}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to,
        type: "document",
        document: {
          id: mediaId,
          filename
        }
      })
    }
  );

  const sendData = await sendResponse.json();

  if (
    !sendResponse.ok ||
    !sendData.messages?.[0]?.id
  ) {
    throw new Error(
      `Error enviando voucher por WhatsApp: ${JSON.stringify(sendData)}`
    );
  }

  const messageId = sendData.messages[0].id;

  console.log("✅ WhatsApp aceptó el mensaje:", messageId);

  return {
    mediaId,
    messageId
  };
}

async function enviarVoucherAlCliente(folio) {
  let filePath = null;
  let envioReclamado = false;

  try {
    let reservation = await obtenerReservaPorFolio(folio);

    if (reservation.estado_pago !== "confirmado") {
      throw new Error("El pago no está confirmado.");
    }

    // Evitar enviar un voucher que ya fue aceptado.
    if (reservation.voucher_estado === "enviado") {
      return {
        ok: true,
        alreadySent: true,
        folio,
        messageId: reservation.voucher_message_id
      };
    }

    // Si todavía no existe el PDF, generarlo.
    if (!reservation.voucher_path) {
      await generarYRegistrarVoucher(folio);
      reservation = await obtenerReservaPorFolio(folio);
    }

    if (!reservation.voucher_path) {
      throw new Error("La reserva no tiene un voucher almacenado.");
    }

    if (reservation.voucher_estado !== "generado") {
      throw new Error(
        `El voucher no está disponible para envío. Estado: ${reservation.voucher_estado}`
      );
    }

    if (!reservation.telefono_whatsapp) {
      throw new Error("La reserva no tiene teléfono de WhatsApp.");
    }

    // Preparar el PDF antes de reclamar el envío.
    filePath = path.join(
      __dirname,
      "comprobantes",
      `envio-${folio}.pdf`
    );

    await descargarVoucherDeSupabase(
      reservation.voucher_path,
      filePath
    );

    // Reclamar el envío de forma atómica.
    const reclamada = await reclamarEnvioVoucher(folio);

    if (!reclamada) {
      throw new Error(
        "No fue posible reclamar el envío. Verifica el estado de la reserva."
      );
    }
    envioReclamado = true;

    // Enviar el documento al cliente.
    const resultado = await sendWhatsAppDocument(
      reservation.telefono_whatsapp,
      filePath,
      `voucher-${folio}.pdf`
    );

    // Registrar el identificador devuelto por Meta.
    await registrarVoucherEnviado(
      folio,
      resultado.messageId
    );

    console.log("🎉 Voucher enviado y registrado:", folio);

    return {
      ok: true,
      folio,
      messageId: resultado.messageId,
      voucherStatus: "enviado"
    };

  } catch (error) {
  console.error(
    "🚨 Error o resultado incierto al enviar voucher:",
    folio,
    error
  );

  if (envioReclamado) {
    try {
      await registrarErrorEnvioVoucher(
        folio,
        error.message
      );

      console.log(
        "⚠️ Error registrado para revisión:",
        folio
      );

    } catch (registroError) {
      console.error(
        "❌ No se pudo registrar el error de envío:",
        registroError
      );
    }
  }

  throw error;

  } finally {
    // Eliminar únicamente el archivo temporal local.
    if (filePath && fs.existsSync(filePath)) {
      try {
        fs.unlinkSync(filePath);
      } catch (cleanupError) {
        console.error(
          "⚠️ No se pudo eliminar el PDF temporal:",
          cleanupError
        );
      }
    }
  }
}

// --------------------------------------------------
// REINTENTAR ENVÍO DE VOUCHER - ADMINISTRACIÓN
// --------------------------------------------------


app.post("/admin/retry-voucher", async (req, res) => {
  try {
    const adminKey = req.headers["x-admin-key"];
    const folio = String(req.body?.folio || "").trim();

    // Verificar clave administrativa
    if (!ADMIN_KEY || !adminKey || adminKey !== ADMIN_KEY) {
      return res.status(401).json({
        ok: false,
        error: "No autorizado"
      });
    }

    // Validar folio
    if (!folio) {
      return res.status(400).json({
        ok: false,
        error: "Falta el folio"
      });
    }

    console.log(`🔄 Solicitud de recuperación de voucher: ${folio}`);

    // Consultar la reserva sin modificar el pago
    const reservation = await obtenerReservaPorFolio(folio);

    if (reservation.estado_pago !== "confirmado") {
      return res.status(409).json({
        ok: false,
        error: "El pago no está confirmado.",
        folio
      });
    }

    // No intervenir en procesos activos o envíos inciertos
    if (
      reservation.voucher_estado === "generando" ||
      reservation.voucher_estado === "enviando"
    ) {
      return res.status(409).json({
        ok: false,
        folio,
        voucherStatus: reservation.voucher_estado,
        message: "El proceso requiere revisión antes de recuperarse."
      });
    }

    // Si ya fue enviado mediante Meta, no duplicar el envío
    if (reservation.voucher_estado === "enviado") {
      return res.json({
        ok: true,
        alreadySent: true,
        folio,
        voucherStatus: "enviado",
        messageId: reservation.voucher_message_id,
        message: "El voucher ya fue enviado anteriormente."
      });
    }

    // Generar o recuperar el voucher almacenado
    const storagePath = await generarYRegistrarVoucher(folio);

    // Crear enlace temporal de descarga
    const downloadUrl = await obtenerUrlDescargaVoucher(storagePath);

    // Consultar estado actualizado
    const currentReservation = await obtenerReservaPorFolio(folio);

    return res.json({
      ok: true,
      folio,
      voucherStatus: currentReservation.voucher_estado,
      deliveryMode: "manual",
      downloadUrl,
      downloadExpiresIn: 300,
      message: "Voucher recuperado. Listo para descargar y enviar manualmente."
    });

  } catch (error) {
    console.error(
      "❌ Error en recuperación de voucher:",
      error
    );

    let currentReservation = null;

    try {
      currentReservation = await obtenerReservaPorFolio(
        String(req.body?.folio || "").trim()
      );
    } catch (readError) {
      console.error("No se pudo consultar el estado actual:", readError);
    }

    return res.status(202).json({
      ok: false,
      paymentConfirmed:
        currentReservation?.estado_pago === "confirmado",
      folio: currentReservation?.folio || null,
      voucherStatus:
        currentReservation?.voucher_estado || "desconocido",
      error: error.message,
      message: "No se completó la recuperación. Revisa el estado antes de intentar nuevamente."
    });
  }
});

// ----------------------------------------------------
// INICIAR SERVIDOR
// ----------------------------------------------------

app.listen(PORT, "0.0.0.0", () => {

  console.log("");
  console.log("🌴 CET Bot iniciado");
  console.log(`🚀 Puerto: ${PORT}`);
  console.log(`🔗 Webhook: /webhook`);
  console.log("");

});
