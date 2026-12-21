const { Telegraf, Markup } = require('telegraf');
const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    delay,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const NodeCache = require('node-cache');
const fs = require('fs');
const path = require('path');

// Token do seu bot Telegram
const TG_TOKEN = process.env.TG_TOKEN || "8622724732:AAEvM6rnxsvZlmPkZs0HpGbyRI58QAZz_YY";
const bot = new Telegraf(TG_TOKEN);

// (Opcional) URL de uma imagem/banner para aparecer em cima do menu
const BANNER_URL = process.env.BANNER_URL || "";

const msgRetryCounterCache = new NodeCache();

let waSock = null;
let reconectando = false;
let statusConexaoAtual = "OFFLINE";
let ultimoCodigoGerado = "--------";
let chatAtivoId = null;

// Guarda quais usuários estão no passo de digitar o número após apertar o botão
const aguardandoNumero = new Set();

function buildLayoutHtml() {
    return [
        "🕸 <b>TG × Baileys Connector</b>",
        "",
        "Hello — <b>Multi-Session Bridge</b>",
        "",
        "<blockquote>This bot manages your WhatsApp connection via Baileys pairing code (8 digits) directly from Telegram.</blockquote>",
        "",
        "<pre>",
        "Information  | Details",
        "-------------+--------------",
        "Engine       | Baileys",
        "Version      | 2.0",
        "Type         | Main Bot",
        "Mode Bot     | Private",
        `Status       | ${statusConexaoAtual}`,
        `Last Code    | ${ultimoCodigoGerado}`,
        "</pre>"
    ].join("\n");
}

function buildMenuKeyboard() {
    return Markup.inlineKeyboard([
        [Markup.button.callback("🔗 Conectar (Código 8 dígitos)", "wa_conectar")],
        [Markup.button.callback("🔄 Atualizar Status", "wa_status"), Markup.button.callback("🔌 Desconectar / Limpar", "wa_limpar")]
    ]);
}

async function enviarLayout(ctx, editar = false) {
    const html = buildLayoutHtml();
    const extra = { parse_mode: 'HTML', ...buildMenuKeyboard() };

    if (editar && ctx.callbackQuery?.message) {
        try {
            if (ctx.callbackQuery.message.photo) {
                await ctx.editMessageCaption(html, extra);
            } else {
                await ctx.editMessageText(html, extra);
            }
            return;
        } catch (e) {
            // Ignora erro caso o conteúdo não tenha mudado
        }
    }

    if (BANNER_URL) {
        await ctx.replyWithPhoto(BANNER_URL, { caption: html, ...extra });
    } else {
        await ctx.reply(html, extra);
    }
}

async function iniciarWhatsApp(numeroTelefone, chatId = null) {
    if (reconectando) return ultimoCodigoGerado;
    reconectando = true;
    if (chatId) chatAtivoId = chatId;

    const pastaSessao = path.join(__dirname, 'sessao_teste');
    const { state, saveCreds } = await useMultiFileAuthState(pastaSessao);
    const { version } = await fetchLatestBaileysVersion();

    waSock = makeWASocket({
        version,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        auth: {
            creds: state.creds,
            keys: makeCacheableSignalKeyStore(state.keys, pino({ level: 'fatal' }).child({ level: 'fatal' }))
        },
        markOnlineOnConnect: true,
        generateHighQualityLinkPreview: true,
        syncFullHistory: false,
        msgRetryCounterCache,
        defaultQueryTimeoutMs: 60000,
        connectTimeoutMs: 60000,
        keepAliveIntervalMs: 10000
    });

    waSock.ev.on('creds.update', saveCreds);

    waSock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect } = update;
        if (connection === 'connecting') {
            statusConexaoAtual = "CONECTANDO...";
        } else if (connection === 'open') {
            reconectando = false;
            statusConexaoAtual = "🟢 ONLINE";
            await waSock.sendPresenceUpdate('available').catch(() => {});
            if (chatAtivoId) {
                await bot.telegram.sendMessage(chatAtivoId, "✅ <b>WhatsApp conectado com sucesso!</b>", { parse_mode: 'HTML' }).catch(() => {});
            }
        } else if (connection === 'close') {
            const status = lastDisconnect?.error?.output?.statusCode;
            statusConexaoAtual = "OFFLINE";
            if (status === DisconnectReason.loggedOut) {
                reconectando = false;
                if (chatAtivoId) {
                    await bot.telegram.sendMessage(chatAtivoId, "⚠️ Sessão desconectada do WhatsApp. Aperte em Conectar para gerar um novo código.").catch(() => {});
                }
                return;
            }
            if (
                status === DisconnectReason.restartRequired ||
                status === DisconnectReason.connectionLost ||
                status === DisconnectReason.timedOut ||
                status
            ) {
                setTimeout(() => {
                    reconectando = false;
                    iniciarWhatsApp(numeroTelefone, chatAtivoId);
                }, 5000);
            } else {
                reconectando = false;
            }
        }
    });

    if (!state.creds.registered && numeroTelefone) {
        const numeroLimpo = numeroTelefone.replace(/[^0-9]/g, '');
        await delay(3000);
        try {
            let codigo = await waSock.requestPairingCode(numeroLimpo);
            codigo = codigo?.match(/.{1,4}/g)?.join("-") || codigo;
            ultimoCodigoGerado = codigo;
            reconectando = false;
            return codigo;
        } catch (error) {
            reconectando = false;
            console.error("Erro ao solicitar código:", error);
            throw error;
        }
    }

    reconectando = false;
    return ultimoCodigoGerado;
}

// /start mostra o menu
bot.start(async (ctx) => {
    chatAtivoId = ctx.chat.id;
    aguardandoNumero.delete(ctx.from.id);
    await enviarLayout(ctx, false);
});

// Botão: Conectar (Código 8 dígitos)
bot.action('wa_conectar', async (ctx) => {
    await ctx.answerCbQuery();
    chatAtivoId = ctx.chat.id;
    aguardandoNumero.add(ctx.from.id);

    await ctx.reply(
        "📱 <b>Envie o seu número do WhatsApp</b> com DDI + DDD (somente números).\n\nExemplo: <code>5591999999999</code>",
        { parse_mode: 'HTML' }
    );
});

// Botão: Atualizar Status
bot.action('wa_status', async (ctx) => {
    await ctx.answerCbQuery('Atualizado!');
    await enviarLayout(ctx, true);
});

// Botão: Desconectar / Limpar sessão
bot.action('wa_limpar', async (ctx) => {
    await ctx.answerCbQuery('Limpando sessão...');
    try {
        const pastaSessao = path.join(__dirname, 'sessao_teste');
        if (waSock) {
            await waSock.logout().catch(() => {});
            waSock = null;
        }
        if (fs.existsSync(pastaSessao)) {
            fs.rmSync(pastaSessao, { recursive: true, force: true });
        }
        reconectando = false;
        statusConexaoAtual = "OFFLINE";
        ultimoCodigoGerado = "--------";
        await enviarLayout(ctx, true);
    } catch (e) {
        await ctx.reply(`❌ Erro ao limpar sessão: ${e.message}`);
    }
});

// Escuta o número enviado pela pessoa após clicar no botão
bot.on('text', async (ctx) => {
    if (!aguardandoNumero.has(ctx.from.id)) return;

    const numeroLimpo = ctx.message.text.replace(/[^0-9]/g, '');
    if (numeroLimpo.length < 10) {
        return ctx.reply("⚠️ Número inválido. Envie apenas números com DDI + DDD.\nExemplo: <code>5591999999999</code>", { parse_mode: 'HTML' });
    }

    aguardandoNumero.delete(ctx.from.id);
    statusConexaoAtual = "CONECTANDO...";
    await ctx.reply("⏳ Gerando seu código de 8 dígitos...");

    try {
        const codigo = await iniciarWhatsApp(numeroLimpo, ctx.chat.id);
        await ctx.reply(
            `✅ <b>Código de pareamento gerado:</b>\n\n<code>${codigo}</code>\n\nNo WhatsApp, vá em <b>Aparelhos conectados → Conectar aparelho → Conectar com número de telefone</b> e digite o código acima.`,
            { parse_mode: 'HTML' }
        );
    } catch (err) {
        statusConexaoAtual = "OFFLINE";
        await ctx.reply(`❌ Falha ao gerar o código: ${err.message}`);
    }
});

bot.launch().then(() => {
    console.log("🤖 Bot do Telegram rodando...");
});

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
