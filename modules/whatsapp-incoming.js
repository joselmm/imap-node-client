/**
 * Utilidades de recepcion de WhatsApp (Baileys).
 */

/**
 * Workaround para WhiskeySockets/Baileys #2858:
 * WhatsApp envia actualizaciones de estado de contactos como stanzas <status>
 * de nivel superior. Baileys 7.0.0-rc14 / 7.0.0 no tiene listener CB:status,
 * por lo que quedan sin ack y el servidor termina deteniendo la entrega de
 * mensajes entrantes y cerrando el stream con 500 Stream Errored (ack).
 *
 * Confirmar esas stanzas mantiene viva la recepcion de mensajes.
 */
export function attachStatusStanzaAckHandler(socket, options = {}) {
  if (!socket?.ws || typeof socket.ws.on !== "function" || typeof socket.sendMessageAck !== "function") {
    return () => {};
  }

  const isActive = typeof options.isActive === "function" ? options.isActive : () => true;
  const onAck = typeof options.onAck === "function" ? options.onAck : () => {};
  const onError = typeof options.onError === "function" ? options.onError : () => {};

  const handleStatusNode = (node) => {
    if (!isActive()) return;
    if (!socket.authState?.creds?.me?.id) return;
    if (!node?.attrs?.id || !node?.attrs?.from) return;

    Promise.resolve(socket.sendMessageAck(node))
      .then(() => onAck(node))
      .catch((error) => onError(error, node));
  };

  socket.ws.on("CB:status", handleStatusNode);
  return () => {
    socket.ws.off?.("CB:status", handleStatusNode);
  };
}

/**
 * Extrae un resumen seguro (sin claves criptograficas ni buffers) de los
 * argumentos tipo pino que usa Baileys al loguear.
 */
export function formatBaileysLogEntry(args = []) {
  if (!Array.isArray(args) || !args.length) return "";

  let context = null;
  let message = "";

  if (typeof args[0] === "string") {
    message = args[0];
  } else if (args[0] && typeof args[0] === "object") {
    context = args[0];
    if (typeof args[1] === "string") {
      message = args[1];
    }
  }

  const details = [];
  if (context) {
    const errObj = context.err || context.error || context.ackErr || context.uploadError;
    const errMessage = typeof errObj === "string"
      ? errObj
      : errObj?.message || "";
    if (errMessage) details.push(`Error: ${errMessage}`);

    const statusCode = context.statusCode ?? errObj?.output?.statusCode ?? errObj?.statusCode;
    if (statusCode !== undefined && statusCode !== null) {
      details.push(`Codigo: ${statusCode}`);
    }

    const reasonTag = context.reasonNode?.tag;
    if (reasonTag) details.push(`Nodo: ${reasonTag}`);

    const ackClass = context.reasonNode?.attrs?.class || context.attrs?.class;
    if (ackClass) details.push(`Clase: ${ackClass}`);

    const ackError = context.attrs?.error;
    if (ackError) details.push(`AckError: ${ackError}`);

    const msgId = context.msgId || context.key?.id;
    if (msgId) details.push(`MsgId: ${msgId}`);

    if (typeof context.key?.fromMe === "boolean") {
      details.push(`FromMe: ${context.key.fromMe}`);
    }

    if (context.opName) details.push(`Op: ${context.opName}`);
  }

  const cleanMessage = String(message || "").trim();
  if (!cleanMessage && !details.length) return "";
  if (!details.length) return cleanMessage;
  if (!cleanMessage) return details.join(" | ");
  return `${cleanMessage} | ${details.join(" | ")}`;
}
