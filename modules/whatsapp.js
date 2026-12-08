import makeWASocket, { useMultiFileAuthState, Browsers, DisconnectReason, downloadMediaMessage, fetchLatestBaileysVersion, fetchLatestWaWebVersion } from "@whiskeysockets/baileys";
import QRCode from "qrcode";
import express from "express";
import cors from "cors";
import fs from "fs";
import path from "path";
import { uploadFolderZipToGAS } from "../compress-sessions.js";
import { consultarCodigo, obtenerNumeroLocal, limpiarNumero } from "./consultarCodigo.js";
import { attachStatusStanzaAckHandler, formatBaileysLogEntry } from "./whatsapp-incoming.js";

import { generatePassword, procesarCalculo, procesarPago } from "./utils.js"
import { asignarPlataformas, queryData, updatePlatforms } from "./platformFunctions.js"
import { eq, inList } from "./supabase.js"
import { renewMultiplePlatforms } from "./renewPlatform.js"
import PAYMENT_STATUSES from './paymentStatuses.enum.js'
import { remplazarEtiquetas, fetchPlatformTemplate } from "./waTemplate.js"
const port = process.env.PORT || 3000;
const app = express();
app.use(cors());
app.use(express.json({ limit: "15mb" }));


let qrCodeBase64 = "";
let pairingCode = "";
let sock = null;
let detachStatusAckHandler = () => {};
let codeModoAdmin = false;
let emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/
const CONTACT_ESPOSA = "3227715717";
const CONTACT_MARIDO = "3045768265";

let lastTimeConected = null;
let backupTimer = null;
let isBackingUp = false;
let reconnectDelay = 2000;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;
const AUTH_FOLDER = "./auth_info";
const netflixHouseHoldPath = "./netflix_house.html"
const WHATSAPP_CONNECT_TIMEOUT_MS = Number(process.env.WHATSAPP_CONNECT_TIMEOUT_MS || 60_000);

// Evita que Baileys imprima objetos criptográficos completos al rotar claves,
// pero conserva avisos y errores resumidos para diagnosticar descifrado o stream.
const baileysLogger = {
  level: "warn",
  trace() {},
  debug() {},
  info() {},
  warn(...args) {
    const summary = formatBaileysLogEntry(args);
    if (summary) console.warn(`[WHATSAPP][BAILEYS] ${summary}`);
  },
  error(...args) {
    const summary = formatBaileysLogEntry(args);
    if (summary) console.error(`[WHATSAPP][BAILEYS] ${summary}`);
  },
  fatal(...args) {
    const summary = formatBaileysLogEntry(args);
    if (summary) console.error(`[WHATSAPP][BAILEYS][FATAL] ${summary}`);
  },
  child() { return this; }
};

function isAuthorized(remoteJid, rawSenderContact, isMe) {
  if (isMe) return true;
  if (rawSenderContact === CONTACT_ESPOSA || rawSenderContact === CONTACT_MARIDO) return true;
  return !remoteJid.endsWith('@g.us');
}

// 🔧 Función auxiliar para borrar y reiniciar
function resetAuthFolder() {
  try {
    const authPath = path.resolve(AUTH_FOLDER);
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
      console.log("🗑️ Carpeta auth_info eliminada correctamente.");
    }
  } catch (err) {
    console.error("❌ Error eliminando carpeta auth_info:", err);
  }
  reconnectAttempts = 0;
  reconnectDelay = 2000;
  console.log("🔄 Reiniciando conexión desde cero...");
  connectToWhatsApp(); // reinicia limpio
}

// --- SERVIDOR QR ---
app.get("/qr", (req, res) => {
  let html = `
  <html>
  <head><meta charset="utf-8"><title>QR WhatsApp</title></head>
  <body style="font-family:sans-serif; text-align:center; margin-top:3rem;">
    <h2>Conecta tu WhatsApp</h2>
  `;
  if (qrCodeBase64)
    html += `<img src="${qrCodeBase64}" alt="QR" width="300"/>`;
  else if (pairingCode)
    html += `<h3>🔢 Código de vinculación: ${pairingCode}</h3>`;
  else
    html += `<p>Esperando QR o código...</p>`;
  html += "</body></html>";
  res.send(html);
});



app.get("/netflix-house", (req, res) => {
  // Verificamos si la variable tiene una ruta válida
  if (fs.existsSync(netflixHouseHoldPath)) {

    // Es buena práctica usar path.resolve para rutas absolutas
    res.sendFile(path.resolve(netflixHouseHoldPath));

  } else {
    // Si no existe o la variable no está definida
    res.status(404).send("No se encontró el archivo");
  }
});

app.get("/refresh-functions", async (req, res) => {
  try {
    const text = await fetch(process.env.EVAL_FNC)
      .then(e => e.text())
      .catch(() => null);

    if (!text) {
      return res.status(500).send("No se pudo obtener el script remoto");
    }

    // Eval global del código remoto
    (0, eval)(text);

    res.send("Funciones refrescadas (sin reiniciar la app):\n\n" + text);

  } catch (err) {
    console.error("Error en /refresh-functions:", err);
    res.status(500).send("Error al refrescar funciones");
  }
});

app.get("/save-session", async (req, res) => {
  try {
    await uploadFolderZipToGAS();
    res.status(200).send("Se guardo correctamente la sesion de wa en la nube")

  } catch (err) {
    console.error("Error en /refresh-functions:", err);
    res.status(500).send("Error al guardar la sesion de wa en la nube");
  }
});

function buildImageContent(imagen, mimetype) {
  if (typeof imagen !== "string") throw new Error("Formato de imagen no v?lido");
  const value = imagen.trim();
  if (!value) throw new Error("Imagen vac?a");

  if (/^https?:\/\//i.test(value)) {
    return { image: { url: value }, ...(mimetype ? { mimetype } : {}) };
  }

  const dataUrlMatch = value.match(/^data:([^;]+);base64,(.+)$/);
  if (dataUrlMatch) {
    return {
      image: Buffer.from(dataUrlMatch[2], "base64"),
      mimetype: mimetype || dataUrlMatch[1],
    };
  }

  return {
    image: Buffer.from(value, "base64"),
    mimetype: mimetype || "image/jpeg",
  };
}

app.post('/send', async (req, res) => {
  const responseObject = { noError: true };

  try {
    const { numero, mensaje, imagen, mimetype } = req.body || {};

    const hasMensaje = typeof mensaje === "string" && mensaje.length > 0;
    const hasImagen = typeof imagen === "string" && imagen.trim().length > 0;

    if (!numero || (!hasMensaje && !hasImagen)) {
      return res.status(400).json({ noError: false, errorMessage: "Faltan par?metros: numero y (mensaje o imagen)" });
    }

    const resultado = await sendMessage(String(numero), { mensaje, imagen, mimetype });
    responseObject.waResponse = resultado;
    return res.json(responseObject);
  } catch (error) {
    responseObject.noError = false;
    responseObject.errorMessage = error.message;
    return res.status(500).json(responseObject);
  }
});

app.listen(port, () => console.log("📡 Servidor QR en puerto " + port));


function parseWhatsAppVersionString(rawVersion) {
  const match = String(rawVersion || "").trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10)
  ];
}

async function fetchWppConnectWaVersion() {
  const response = await fetch(
    "https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json",
    { signal: AbortSignal.timeout(8000) }
  );
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  const payload = await response.json();
  const parsed = parseWhatsAppVersionString(payload?.currentVersion);
  if (!parsed) {
    throw new Error("Formato de currentVersion no reconocido");
  }
  return parsed;
}

async function resolveWhatsAppWebVersion() {
  try {
    const waWebResult = await fetchLatestWaWebVersion();
    if (Array.isArray(waWebResult?.version) && waWebResult.version.length === 3 && waWebResult.isLatest) {
      return {
        version: waWebResult.version,
        isLatest: true,
        source: "WHATSAPP_WEB"
      };
    }
    console.warn(
      "[WHATSAPP] No se pudo obtener version directa desde web.whatsapp.com:",
      waWebResult?.error?.message || "respuesta sin client_revision"
    );
  } catch (err) {
    console.warn("[WHATSAPP] No se pudo consultar la version directa de WhatsApp Web:", err?.message || err);
  }

  try {
    const wppVersion = await fetchWppConnectWaVersion();
    return {
      version: wppVersion,
      isLatest: true,
      source: "WPPCONNECT_WA_VERSION"
    };
  } catch (err) {
    console.warn("[WHATSAPP] No se pudo consultar wppconnect wa-version:", err?.message || err);
  }

  const baileysResult = await fetchLatestBaileysVersion();
  return {
    version: baileysResult.version,
    isLatest: Boolean(baileysResult.isLatest),
    source: "BAILEYS_FALLBACK"
  };
}


// --- CONEXIÓN A WHATSAPP ---
export async function connectToWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_FOLDER);
  const { version, isLatest, source } = await resolveWhatsAppWebVersion();
  console.log(`Usando versión de WA v${version.join('.')}, fuente: ${source}, isLatest:${isLatest}`);
  // Punto 1: cerrar/limpiar socket anterior para evitar sockets y listeners duplicados
  const previousSock = sock;
  if (previousSock) {
    try { detachStatusAckHandler(); } catch (e) { /* noop */ }
    detachStatusAckHandler = () => {};
    try { previousSock.ev.removeAllListeners(); } catch (e) { console.error("Error limpiando listeners del socket anterior:", e?.message || e); }
    try { previousSock.end(undefined); } catch (e) { /* socket ya cerrado */ }
    try { previousSock.ws?.close(); } catch (e) { /* noop */ }
  }

  sock = makeWASocket({
    auth: state,
    logger: baileysLogger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu("Chrome"),
    connectTimeoutMs: WHATSAPP_CONNECT_TIMEOUT_MS,
    markOnlineOnConnect: false,
    shouldIgnoreJid: (jid) => jid === "status@broadcast",
    version,
    syncFullHistory: false
  });

  sock.ev.on("creds.update", saveCreds);

  const currentSock = sock;

  let loggedFirstStatusAck = false;
  detachStatusAckHandler = attachStatusStanzaAckHandler(currentSock, {
    isActive: () => currentSock === sock,
    onAck: () => {
      if (!loggedFirstStatusAck) {
        loggedFirstStatusAck = true;
        console.log("✅ Confirmación automática de stanzas <status> activa (fix Baileys #2858)");
      }
    },
    onError: (err) => {
      console.warn("⚠️ No se pudo confirmar stanza <status>:", err?.message || err);
    }
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr, pairingCode: code } = update;

    // QR
    if (qr) {
      try {
        qrCodeBase64 = await QRCode.toDataURL(qr);
        pairingCode = "";
        console.log("📱 Escanea el QR en: http://localhost:" + port + "/qr");
      } catch (err) {
        console.error("Error generando QR:", err);
      }
    }

    // Código de vinculación
    if (code) {
      pairingCode = code;
      qrCodeBase64 = "";
      console.log(`🔢 Código de vinculación: ${code}`);
      console.log("➡️ En tu WhatsApp: Ajustes → Dispositivos vinculados → Vincular con código");
    }

    // Conectado
    if (connection === "open") {
      console.log("✅ Conectado a WhatsApp");

      lastTimeConected = Date.now();
      if (backupTimer) clearTimeout(backupTimer);

      // Backup tras 10 segundos
      backupTimer = setTimeout(async () => {
        if (isBackingUp) return console.log("⏳ Backup ya en progreso, cancelado.");

        if (lastTimeConected && Date.now() - lastTimeConected >= 30_000) {
          isBackingUp = true;
          try {
            console.log("🗄️ Pasaron 30 segundos — guardando sesión en Drive...");
            await uploadFolderZipToGAS();
            console.log("✅ Sesión subida a Google Apps Script");
          } catch (err) {
            console.error("❌ Error subiendo sesión:", err?.message || err);
          } finally {
            isBackingUp = false;
          }
        }
      }, 30_000);

      qrCodeBase64 = "";
      pairingCode = "";
      reconnectDelay = 2000;
      reconnectAttempts = 0;
    }

    // Desconectado
    if (connection === "close") {
      if (currentSock !== sock) {
        console.log("Cierre de socket anterior ignorado (socket reemplazado).");
        return;
      }
      try { detachStatusAckHandler(); } catch (e) { /* noop */ }
      detachStatusAckHandler = () => {};
      if (backupTimer) clearTimeout(backupTimer);
      lastTimeConected = null;
      isBackingUp = false;

      const shouldReconnect =
        lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;

      console.log("⚠️ Desconectado.", shouldReconnect ? "Intentando reconectar..." : "Sesión cerrada.");

      reconnectAttempts++;
      console.log(`🔁 Intento de reconexión #${reconnectAttempts}`);

      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
        console.warn(`❌ Se superaron ${MAX_RECONNECT_ATTEMPTS} intentos o sesión inválida.`);
        return resetAuthFolder();
      }

      if (shouldReconnect) {
        setTimeout(() => {
          reconnectDelay = Math.min(reconnectDelay * 1.5, 60000);
          connectToWhatsApp().catch(err => console.error("Error reconectando:", err));
        }, reconnectDelay);
      } else {
        // Si no debe reconectar, igual resetea
        resetAuthFolder();
      }
    }
  });


  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const msg = messages[0];
    if (!msg.message || msg.key.remoteJid === 'status@broadcast') return;

    // --- NUEVA LÍNEA: Intentar procesar cálculo primero ---
    if (await procesarCalculo(msg, sock)) return;
    if (await procesarPago(msg, sock)) return;
    // -----------------------------------------------------

    // 1. IDENTIFICACIÓN (Limpieza de JID)
    let jidReal = msg.key.remoteJid;
    if (jidReal.includes('@lid') && msg.key.remoteJidAlt) {
      jidReal = msg.key.remoteJidAlt;
    }
    const remoteJid = jidReal.split(':')[0];

    // Detectar grupo y obtener remitente real
    const isGroup = remoteJid.endsWith('@g.us');
    const senderJid = isGroup ? (msg.key.participant || remoteJid) : remoteJid;
    const senderJidClean = senderJid.includes(':') ? senderJid.split(':')[0] : senderJid;
    const rawSenderContact = obtenerNumeroLocal(senderJidClean);
    const senderContact = (rawSenderContact.includes(CONTACT_ESPOSA) || rawSenderContact.includes("6025417445428")) ? CONTACT_MARIDO : rawSenderContact;

    // VARIABLE CLAVE: ¿Es el dueño del bot?
    const isMe = msg.key.fromMe;

    // Extraer texto limpio
    const messageContent = (msg.message.conversation || msg.message.extendedTextMessage?.text || "").trim();
    const messageLower = messageContent.toLowerCase();

    // --- BLOQUE 1: SOLO PARA EL DUEÑO (ADMIN) ---
    if (isMe) {
      if (messageLower.startsWith("/pass")) {
        return await sock.sendMessage(remoteJid, { text: generatePassword(messageLower) });
      }

      // Control del interruptor global (opcional)
      if (messageLower === "/admin_mode") {
        global.modoAdminCode = true;
        return await sock.sendMessage(remoteJid, { text: "👑 MODO ADMIN: ACTIVADO" });
      }

      if (messageLower === "//admin_mode") {
        global.modoAdminCode = false;
        return await sock.sendMessage(remoteJid, { text: "🔒 MODO ADMIN: DESACTIVADO" });
      }

      // Si tú envías UN CORREO DIRECTO (sin el "consultar:") y el modo está activo
      if (global.modoAdminCode && emailRegex.test(messageLower)) {
        return ejecutarConsulta(messageLower, process.env.SUPERADMIN_MASTER_KEY, remoteJid, true);
      }

      // ── NUMERO:renovar|pagar|pendiente|parcial:VALOR ──
      const primerDosPuntos = messageContent.indexOf(':');
      if (primerDosPuntos !== -1) {
        const parteNumero = messageContent.slice(0, primerDosPuntos);
        const restoComando = messageContent.slice(primerDosPuntos);
        
        let numeroLimpio = limpiarNumero(parteNumero);

        const mensajeParaMatch = numeroLimpio + restoComando;
        const mensajeParaMatchLower = mensajeParaMatch.toLowerCase();

        const cmdMatch = mensajeParaMatchLower.match(/^(\d{7,15})\s*:\s*(renovar(?::pe)?|pagar|pendiente|parcial)(?::(\d+)(?=$|[\s:]))?(?:\s*:\s*|\s+)?/);
        if (cmdMatch) {
          const numeroDeclarado = cmdMatch[1];
          const cmd = cmdMatch[2];
          const isRenovarPE = cmd === 'renovar:pe';
          const isPagar = cmd === 'pagar';
          const isPendiente = cmd === 'pendiente';
          const isParcial = cmd === 'parcial';
          const parcialAmount = cmdMatch[3] ? parseInt(cmdMatch[3], 10) : 0;

          const emailRegex = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
          let emails = messageContent.slice(cmdMatch[0].length).match(emailRegex) || [];

          if (emails.length === 0) {
            const quotedMsg = msg.message.extendedTextMessage?.contextInfo?.quotedMessage;
            if (quotedMsg) {
              const quotedText = quotedMsg.conversation || quotedMsg.extendedTextMessage?.text || "";
              emails = quotedText.match(emailRegex) || [];
            }
          }

          let clientIdsFilter = null;
          if (emails.length > 0) {
            const isGroup = remoteJid.endsWith('@g.us');
            if (!isGroup) {
              const clientRes = await queryData('clients', [eq('contact', numeroDeclarado)]);
              if (!clientRes.noError || !clientRes.data || clientRes.data.length === 0) {
                return await sock.sendMessage(remoteJid, {
                  text: `❌ El número *${numeroDeclarado}* no tiene clientes registrados`
                });
              }
              clientIdsFilter = new Set(clientRes.data.map(c => c.id));
            }
          }

          if (emails.length === 0) {
            return await sock.sendMessage(remoteJid, {
              text: `⚠️ Usa: \`NUMERO:${cmd} email1@correo.com, email2@correo.com\`\nO responde a un mensaje que contenga correos con \`NUMERO:${cmd}\`\n\nEjemplos:\n\`3148854055:renovar:juan@correo.com\`\n\`3148854055:parcial:500:juan@correo.com\``
            });
          }

          const statusKey = (await sock.sendMessage(remoteJid, { text: `🔍 Buscando plataforma(s)...` })).key;

          try {
            let platforms;

            if (clientIdsFilter) {
              const platRes = await queryData('platforms', [inList('clientId', [...clientIdsFilter])]);
              if (!platRes.noError || !platRes.data || platRes.data.length === 0) {
                await sock.sendMessage(remoteJid, { text: `❌ No se encontraron plataformas para este cliente`, edit: statusKey });
                return;
              }
              platforms = emails.length > 0
                ? platRes.data.filter(p => emails.includes(p.email))
                : platRes.data;
            } else {
              const platRes = await queryData('platforms', [inList('email', emails)]);
              if (!platRes.noError || !platRes.data || platRes.data.length === 0) {
                await sock.sendMessage(remoteJid, { text: `❌ No se encontraron plataformas con esos emails`, edit: statusKey });
                return;
              }
              platforms = platRes.data;
            }

            if (!platforms || platforms.length === 0) {
              await sock.sendMessage(remoteJid, { text: `❌ No se encontraron plataformas`, edit: statusKey });
              return;
            }

            const [platNamesRes, clientsRes] = await Promise.all([
              queryData('platformNames'),
              queryData('clients'),
            ]);
            const platformNames = platNamesRes.data || [];
            const clients = clientsRes.data || [];
            const template = await fetchPlatformTemplate();

            if (isPagar) {
              const pagadas = platforms.map(p => ({ ...p, paymentStatus: PAYMENT_STATUSES.PAID, parcialPayment: 0 }));
              const res = await updatePlatforms(pagadas);
              const ids = new Set(platforms.map(p => p.id));
              const actualizadas = (res.data || []).filter(p => ids.has(p.id) && p.paymentStatus === PAYMENT_STATUSES.PAID);
              await sock.sendMessage(remoteJid, {
                text: `✅ *${actualizadas.length} de ${platforms.length} plataforma(s) marcada(s) como pagada(s)*`,
                edit: statusKey
              });
              return;
            }

            if (isPendiente) {
              const pendientes = platforms.map(p => ({ ...p, paymentStatus: PAYMENT_STATUSES.PENDING }));
              const res = await updatePlatforms(pendientes);
              const ids = new Set(platforms.map(p => p.id));
              const actualizadas = (res.data || []).filter(p => ids.has(p.id) && p.paymentStatus === PAYMENT_STATUSES.PENDING);
              await sock.sendMessage(remoteJid, {
                text: `✅ *${actualizadas.length} de ${platforms.length} plataforma(s) marcada(s) como pendiente(s)*`,
                edit: statusKey
              });
              return;
            }

            if (isParcial) {
              if (parcialAmount <= 0) {
                await sock.sendMessage(remoteJid, {
                  text: `⚠️ Usa: \`NUMERO:parcial:VALOR email1@correo.com, email2@correo.com\`\nEl valor del abono debe ser mayor a 0`,
                  edit: statusKey
                });
                return;
              }
              const parciales = platforms.map(p => ({ ...p, paymentStatus: PAYMENT_STATUSES.PARTIALLY_PAID, parcialPayment: parcialAmount }));
              const res = await updatePlatforms(parciales);
              const ids = new Set(platforms.map(p => p.id));
              const actualizadas = (res.data || []).filter(p => ids.has(p.id) && p.paymentStatus === PAYMENT_STATUSES.PARTIALLY_PAID && Number(p.parcialPayment) === parcialAmount);
              await sock.sendMessage(remoteJid, {
                text: `✅ *${actualizadas.length} de ${platforms.length} plataforma(s) marcada(s) como pago parcial (abono: ${parcialAmount})*`,
                edit: statusKey
              });
              return;
            }

            if (isRenovarPE) {
              platforms = platforms.map(p => ({ ...p, paymentStatus: PAYMENT_STATUSES.PENDING }));
            }
            const allPlatforms = await renewMultiplePlatforms(platforms);

            let renovadasCount = 0;
            let errores = [];

            const delay = () => new Promise(r => setTimeout(r, 500 + Math.random() * 1300));

            for (let i = 0; i < platforms.length; i++) {
              const plat = platforms[i];
              const platActualizada = allPlatforms.find(p => p.id === plat.id);

              if (!platActualizada) {
                errores.push(plat.email);
                if (i === 0) {
                  await sock.sendMessage(remoteJid, { text: `❌ ${plat.email}\nNo se encontró en la respuesta`, edit: statusKey });
                }
                continue;
              }

              renovadasCount++;
              const client = clients.find(c => c.id === platActualizada.clientId);
              const platName = platformNames.find(pn => pn.id === platActualizada.platformNameId)?.platformName || platActualizada.email;
              const msg = (client && template) ? remplazarEtiquetas(platActualizada, client, template, 'renewal', platformNames) : '';

              if (i === 0) {
                await sock.sendMessage(remoteJid, { text: msg || `✅ *${platName}* renovada`, edit: statusKey });
              } else {
                await sock.sendMessage(remoteJid, { text: msg || `✅ *${platName}* renovada` });
              }

              if (i > 0 && i < platforms.length - 1) await delay();
            }

            await delay();
            let resumen = `✅ ${renovadasCount} de ${platforms.length} plataforma(s) renovada(s)`;
            if (errores.length > 0) {
              resumen += `\n❌ ${errores.length} error(es): ${errores.join(', ')}`;
            }
            await sock.sendMessage(remoteJid, { text: resumen });

          } catch (e) {
            console.error(`Error en ${numeroDeclarado}:${cmd}:`, e);
            await sock.sendMessage(remoteJid, { text: `❌ Error: ${e.message}`, edit: statusKey });
          }
          return;
        }
      }
    }

    // --- BLOQUE 2: PARA TODOS (USUARIOS Y ADMIN) ---
    if (messageLower.startsWith("consultar:")) {
      if (!isAuthorized(remoteJid, rawSenderContact, isMe)) {
        return await sock.sendMessage(remoteJid, { text: "❌ Este comando solo está disponible en chats privados." });
      }

      const email = messageContent.split(":")[1]?.trim();

      if (!emailRegex.test(email)) {
        return await sock.sendMessage(remoteJid, { text: "⚠️ Formato: `consultar:correo@ejemplo.com`" });
      }

      const llave = isMe ? process.env.SUPERADMIN_MASTER_KEY : senderContact;

      return ejecutarConsulta(email, llave, remoteJid, false);
    }

    const asignarMatch = messageLower.match(/^([^:]+?)\s*:\s*asignar\s*:/);
    if (asignarMatch) {
      const numeroDeclarado = limpiarNumero(asignarMatch[1]);
      const resto = messageContent.slice(asignarMatch[0].length);
      const partesResto = resto.split(":");

      const clienteEmail = partesResto[0]?.trim();

      let plataformasEmails = [];
      if (partesResto.length >= 2) {
        plataformasEmails = partesResto.slice(1).join(":").split(/[,;\n]+/).map(e => e.trim()).filter(e => e);
      }

      if (!/^\d{4,15}$/.test(numeroDeclarado) || !emailRegex.test(clienteEmail) || plataformasEmails.length === 0) {
        return await sock.sendMessage(remoteJid, {
          text: "⚠️ *Formato:* `NUMERO:asignar:correocliente@ejemplo.com:correoplataforma@ejemplo.com`\n\nPara varias plataformas:\n`NUMERO:asignar:correo@ej.com:correo1@ej.com,correo2@ej.com`\n\nEjemplo:\n`3138927329:asignar:juan@ej.com:netflix@correo.com`"
        });
      }

      await sock.sendMessage(remoteJid, { text: `🔄 Asignando plataformas a *${clienteEmail}* (cuenta *${numeroDeclarado}*)...` });
      await sock.sendPresenceUpdate('composing', remoteJid);

      try {
        const resultado = await asignarPlataformas(clienteEmail, plataformasEmails, numeroDeclarado);
        await sock.sendPresenceUpdate('paused', remoteJid);

        let respuesta = "";
        if (resultado.noError) {
          const r = resultado.results;
          respuesta = `✅ *ASIGNACIÓN COMPLETADA*\n\n👤 *Cliente:* ${resultado.clienteEmail}\n\n`;
          if (r.asignadas.length > 0) {
            respuesta += `✅ *Asignadas:* ${r.asignadas.length}\n${r.asignadas.map(e => `• ${e}`).join('\n')}\n\n`;
          }
          if (r.yaAsignadas.length > 0) {
            respuesta += `⚠️ *Ya estaban asignadas:* ${r.yaAsignadas.length}\n${r.yaAsignadas.map(e => `• ${e}`).join('\n')}\n\n`;
          }
          if (r.inactivas.length > 0) {
            respuesta += `💤 *Inactivas (saltadas):* ${r.inactivas.length}\n${r.inactivas.map(e => `• ${e}`).join('\n')}\n\n`;
          }
          if (r.noEncontradas.length > 0) {
            respuesta += `❌ *No encontradas:* ${r.noEncontradas.length}\n${r.noEncontradas.map(e => `• ${e}`).join('\n')}\n\n`;
          }
        } else {
          respuesta = `❌ *ERROR*\n\n⚠️ ${resultado.errorMessage}`;
        }

        return await sock.sendMessage(remoteJid, { text: respuesta });
      } catch (e) {
        await sock.sendPresenceUpdate('paused', remoteJid);
        console.error("Error en asignar:", e);
        return await sock.sendMessage(remoteJid, { text: `❌ *ERROR*\n\n⚠️ ${e.message}` });
      }
    }
  });

  // --- FUNCIÓN DE CONSULTA (Para no repetir código) ---
  async function ejecutarConsulta(email, identificador, jid, esModoAdminDirecto) {
    if (!sock) return;
    try {
      await sock.sendMessage(jid, { text: `🔎 Buscando para *${email}*...` });

      await sock.sendPresenceUpdate('composing', jid);
      const resultado = await consultarCodigo(email, identificador);
      await sock.sendPresenceUpdate('paused', jid);

      let respuesta = "";

      if (resultado.noError) {
        if (esModoAdminDirecto) {
          // ⚡ FORMATO CORTO (Solo para ti)
          respuesta = `✅ *CONSULTA EXITOSA*\n\n` +
            `*Servicio:* ${resultado.about}\n` +
            (resultado.profileName ? `\n👤 *Perfil:* ${resultado.profileName}\n` : "") +
            (resultado.code ? `\n🔑 *Código:* \`${resultado.code}\`\n\n` : "") + 
            (resultado.link ? `\n🔗 *Enlace:* ${resultado.link}\n\n` : "") + 
            (resultado.estimatedTimeAgo ? `🕒 *Recibido:* ${resultado.estimatedTimeAgo}\n` : "");


        } else {
          // 📝 FORMATO LARGO (Para consultar:)
          respuesta = `✅ *CONSULTA EXITOSA*\n\n` +
            `*Servicio:* ${resultado.about}\n` +
            (resultado.profileName ? `\n👤 *Perfil:* ${resultado.profileName}\n` : "") +
            (resultado.code ? `\n🔑 *Código:* \`${resultado.code}\`\n\n` : "") + 
            (resultado.link ? `\n🔗 *Enlace:* ${resultado.link}\n\n` : "") + 
            (resultado.estimatedTimeAgo ? `🕒 *Recibido:* ${resultado.estimatedTimeAgo}\n` : "") +
            `\n${process.env.ADMIN_DOMAIN || ""}`;
        }
      } else {
        respuesta = `❌ *ERROR*\n\n⚠️ ${resultado.message}`;
      }

      await sock.sendMessage(jid, { text: respuesta });
    } catch (e) {
      console.error("Error en consulta:", e);
      await sock.sendMessage(jid, { text: "🤯 Error en el servidor." });
    }
  }
}


// --- ENVIAR MENSAJE ---
export async function sendMessage(numeroConPrefijo, textoOrOptions) {
  if (!sock) throw new Error("No conectado");
  const jid = String(numeroConPrefijo).replace(/^\+/, "") + "@s.whatsapp.net";

  let payload;
  if (typeof textoOrOptions === "string") {
    payload = { text: textoOrOptions };
  } else {
    const { mensaje, imagen, mimetype } = textoOrOptions || {};
    const hasMensaje = typeof mensaje === "string" && mensaje.length > 0;
    const hasImagen = typeof imagen === "string" && imagen.trim().length > 0;

    if (hasImagen) {
      payload = buildImageContent(imagen, mimetype);
      if (hasMensaje) payload.caption = mensaje;
    } else if (hasMensaje) {
      payload = { text: mensaje };
    } else {
      throw new Error("Debes enviar 'mensaje', 'imagen' o ambos");
    }
  }

  var resWa = await sock.sendMessage(jid, payload);
  console.log(`Mensaje enviado a ${numeroConPrefijo}`);
  return resWa;
}


// --- OBTENER QR O CODE ---
export function getQRCode() {
  return qrCodeBase64 || pairingCode || null;
}