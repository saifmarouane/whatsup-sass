const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
} = require("@whiskeysockets/baileys");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const qrcode = require("qrcode");
const fs = require("fs");

// Load environment variables
require("dotenv").config();

class WhatsAppEngine {
    constructor() {
        this.app = express();
        this.server = http.createServer(this.app);

        // Get configuration from environment variables
        const APP_URL = process.env.APP_URL || "http://localhost:8000";
        const CORS_ORIGINS = [
            APP_URL,
            "http://localhost:8000",
            "http://127.0.0.1:8000",
        ];

        this.io = new Server(this.server, {
            cors: { origin: CORS_ORIGINS, methods: ["GET", "POST"] },
        });

        this.sock = null;
        this.qrCode = null;
        this.status = "disconnected";
        this.sessionPath = "./whatsapp-session";
        this.messages = new Map(); // Store recent messages
        this.conversations = new Map(); // Store conversations
        this.webhookUrl =
            process.env.WEBHOOK_URL || `${APP_URL}/webhook/whatsapp`;

        this.setupMiddleware();
        this.setupRoutes();
        this.setupSocketIO();
        this.connect();
    }

    setupMiddleware() {
        this.app.use(express.json());
        this.app.use((req, res, next) => {
            res.header("Access-Control-Allow-Origin", "*");
            res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            res.header("Access-Control-Allow-Headers", "Content-Type");
            if (req.method === "OPTIONS") return res.sendStatus(200);
            next();
        });
    }

    setupRoutes() {
        this.app.get("/status", (req, res) => {
            res.json({ status: this.status, qr: this.qrCode });
        });

        this.app.post("/disconnect", async (req, res) => {
            try {
                if (this.sock && this.status === "connected") {
                    await this.sock.logout();
                    this.cleanup();
                    setTimeout(() => this.connect(), 1000);
                    res.json({
                        success: true,
                        message: "Disconnected successfully",
                    });
                } else {
                    res.json({
                        success: false,
                        error: "Not connected to WhatsApp",
                    });
                }
            } catch (error) {
                this.cleanup();
                setTimeout(() => this.connect(), 1000);
                res.json({ success: true, message: "Disconnected" });
            }
        });

        this.app.post("/send", async (req, res) => {
            if (this.status !== "connected") {
                return res
                    .status(400)
                    .json({ error: "WhatsApp not connected" });
            }

            const { number, message } = req.body;
            if (!number || !message) {
                return res
                    .status(400)
                    .json({ error: "Number and message are required" });
            }

            try {
                const results = await this.sock.onWhatsApp(number);
                if (!results?.length) {
                    return res
                        .status(400)
                        .json({ error: "Invalid number format" });
                }

                const result = results[0];
                if (!result.exists) {
                    return res
                        .status(400)
                        .json({ error: "Number not found on WhatsApp" });
                }

                const sentMessage = await this.sock.sendMessage(result.jid, {
                    text: message,
                });

                // Send webhook notification for sent message
                this.sendWebhook("message_sent", {
                    phone_number: number,
                    message_id: sentMessage.key.id,
                    message_content: message,
                    timestamp: Date.now(),
                });

                res.json({
                    success: true,
                    message: "Message sent successfully",
                    messageId: sentMessage.key.id,
                });
            } catch (error) {
                res.status(500).json({ error: "Failed to send message" });
            }
        });

        this.app.get("/check/:number", async (req, res) => {
            if (this.status !== "connected") {
                return res
                    .status(400)
                    .json({ error: "WhatsApp not connected" });
            }

            try {
                const results = await this.sock.onWhatsApp(req.params.number);
                if (!results?.length) {
                    return res.json({
                        exists: false,
                        message: "Invalid number format",
                    });
                }

                const result = results[0];
                res.json({
                    exists: result.exists,
                    number: req.params.number,
                    message: result.exists
                        ? "Number exists on WhatsApp"
                        : "Number not found on WhatsApp",
                });
            } catch (error) {
                res.status(500).json({ error: "Failed to check number" });
            }
        });

        // Get recent messages from a specific number
        this.app.get("/messages/:number", async (req, res) => {
            if (this.status !== "connected") {
                return res
                    .status(400)
                    .json({ error: "WhatsApp not connected" });
            }

            try {
                const { number } = req.params;
                const limit = parseInt(req.query.limit) || 20;

                // Format number to JID
                const results = await this.sock.onWhatsApp(number);
                if (!results?.length || !results[0].exists) {
                    return res
                        .status(400)
                        .json({ error: "Number not found on WhatsApp" });
                }

                const jid = results[0].jid;

                // For now, return stored messages or empty array
                // This is a simplified implementation
                const storedMessages = this.messages.get(jid) || [];

                res.json({
                    success: true,
                    number: number,
                    messages: storedMessages.slice(-limit), // Get last N messages
                });
            } catch (error) {
                console.error("Error fetching messages:", error);
                res.status(500).json({ error: "Failed to fetch messages" });
            }
        });

        // Get conversation list
        this.app.get("/conversations", async (req, res) => {
            if (this.status !== "connected") {
                return res
                    .status(400)
                    .json({ error: "WhatsApp not connected" });
            }

            try {
                const limit = parseInt(req.query.limit) || 20;

                // For now, return conversations from stored messages
                const conversations = [];
                let count = 0;

                for (const [jid, messages] of this.conversations.entries()) {
                    if (count >= limit) break;

                    const number = jid
                        .replace("@s.whatsapp.net", "")
                        .replace("@g.us", "");
                    const isGroup = jid.includes("@g.us");

                    if (!isGroup) {
                        // Only individual chats
                        const lastMessage = messages[messages.length - 1];
                        conversations.push({
                            id: jid,
                            number: number,
                            name: number, // Use number as name for now
                            isGroup: false,
                            unreadCount: 0, // Simplified for now
                            lastMessage: lastMessage?.message || "No messages",
                            lastMessageTime:
                                lastMessage?.timestamp || Date.now(),
                            lastMessageFromMe: lastMessage?.fromMe || false,
                        });
                        count++;
                    }
                }

                res.json({
                    success: true,
                    conversations: conversations,
                });
            } catch (error) {
                console.error("Error fetching conversations:", error);
                res.status(500).json({
                    error: "Failed to fetch conversations",
                });
            }
        });

        // Mark messages as read
        this.app.post("/mark-read", async (req, res) => {
            if (this.status !== "connected") {
                return res
                    .status(400)
                    .json({ error: "WhatsApp not connected" });
            }

            try {
                const { number } = req.body;

                const results = await this.sock.onWhatsApp(number);
                if (!results?.length || !results[0].exists) {
                    return res
                        .status(400)
                        .json({ error: "Number not found on WhatsApp" });
                }

                const jid = results[0].jid;
                await this.sock.readMessages([
                    { remoteJid: jid, id: "", participant: "" },
                ]);

                res.json({ success: true, message: "Messages marked as read" });
            } catch (error) {
                console.error("Error marking messages as read:", error);
                res.status(500).json({
                    error: "Failed to mark messages as read",
                });
            }
        });
    }

    setupSocketIO() {
        this.io.on("connection", (socket) => {
            socket.emit("status", this.status);
            if (this.qrCode) socket.emit("qr", this.qrCode);
        });
    }

  async connect() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState(
            this.sessionPath
        );
        const { version } = await fetchLatestBaileysVersion();

        console.log('🔌 Connecting to WhatsApp...', { version });

        this.sock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            browser: ['WhatsApp Engine', 'Chrome', '10.0'],
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: undefined,
            keepAliveIntervalMs: 30000,
            // Remove the logger option or use proper Pino logger
        });

        this.sock.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect, qr } = update;

            console.log('📡 Connection update:', {
                connection,
                hasQR: !!qr,
                statusCode: lastDisconnect?.error?.output?.statusCode
            });

            if (qr) {
                console.log('✅ QR Code received! Generating data URL...');
                this.qrCode = await qrcode.toDataURL(qr);
                this.status = "qr";
                console.log('✅ QR Code ready, broadcasting...');
                this.broadcast();
            }

            if (connection === "close") {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.log('❌ Connection closed', {
                    statusCode,
                    shouldReconnect,
                    reason: lastDisconnect?.error?.message
                });

                if (shouldReconnect) {
                    console.log('🔄 Reconnecting in 5 seconds...');
                    setTimeout(() => this.connect(), 5000);
                } else {
                    console.log('🚪 Logged out, cleaning up...');
                    this.cleanup();
                }

                this.status = "disconnected";
                this.qrCode = null;
                this.broadcast();
            } else if (connection === "open") {
                console.log('✅ Connection opened! WhatsApp is ready');
                this.status = "connected";
                this.qrCode = null;
                this.broadcast();
            }
        });

        this.sock.ev.on("creds.update", saveCreds);

        // Your existing message handlers...
        this.sock.ev.on("messages.upsert", async (m) => {
            // ... your existing code
        });

        this.sock.ev.on("messages.update", async (updates) => {
            // ... your existing code
        });

    } catch (error) {
        console.error("❌ Connection error:", error.message);
        console.log('🔄 Retrying in 10 seconds...');
        this.status = "disconnected";
        this.broadcast();
        setTimeout(() => this.connect(), 10000);
    }
}

    cleanup() {
        this.sock = null;
        this.qrCode = null;
        this.status = "disconnected";
        if (fs.existsSync(this.sessionPath)) {
            fs.rmSync(this.sessionPath, { recursive: true, force: true });
        }
        this.broadcast();
    }

    broadcast() {
        this.io.emit("status", this.status);
        this.io.emit("qr", this.qrCode);
    }

    async sendWebhook(eventType, data) {
        try {
            const axios = require("axios");

            const webhookData = {
                event_type: eventType,
                timestamp: Date.now(),
                data: data,
            };

            console.log(`📤 Sending webhook: ${eventType}`, data);

            const response = await axios.post(this.webhookUrl, webhookData, {
                headers: {
                    "Content-Type": "application/json",
                    "User-Agent": "WhatsApp-Engine/1.0",
                    Accept: "application/json",
                    "X-Requested-With": "XMLHttpRequest",
                },
                timeout: 10000,
                validateStatus: function (status) {
                    return status < 500; // Accept any status code less than 500
                },
            });

            if (response.status >= 400) {
                throw new Error(
                    `HTTP ${response.status}: ${response.statusText}`
                );
            }

            console.log(`✅ Webhook sent successfully: ${eventType}`);
        } catch (error) {
            console.error(
                `❌ Failed to send webhook: ${eventType}`,
                error.message
            );

            // Log more details for debugging
            if (error.response) {
                console.error(`Response status: ${error.response.status}`);
                console.error(`Response data:`, error.response.data);
            } else if (error.request) {
                console.error("No response received from webhook URL");
            }
        }
    }

    start() {
        const port = process.env.WHATSAPP_ENGINE_PORT || 3000;
        this.server.listen(port, () => {
            console.log(`🚀 WhatsApp Engine running on port ${port}`);
            console.log(
                `📡 CORS origins: ${
                    process.env.APP_URL || "http://localhost:8000"
                }`
            );
            console.log(`🔗 Webhook URL: ${this.webhookUrl}`);
        });
    }
}

new WhatsAppEngine().start();
