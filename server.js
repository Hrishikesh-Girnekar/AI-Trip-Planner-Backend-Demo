const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const http = require("http");
const socketIo = require("socket.io");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config();

// Import middleware
const security = require("./middleware/security");
const {
  logger,
  morganLogger,
  errorLogger,
  requestLogger,
} = require("./middleware/logging");

const app = express();
const server = http.createServer(app);
const shutdownTimeout = 10_000;
const clientBuildPath =
  process.env.CLIENT_BUILD_PATH ||
  path.resolve(__dirname, "../client/build");

const allowedOrigins = [
  "https://ai-trip-planner-frontend-one.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  ...(process.env.FRONTEND_URL
    ? process.env.FRONTEND_URL.split(",").map((origin) => origin.trim()).filter(Boolean)
    : []),
];

const isAllowedOrigin = (origin) => !origin || allowedOrigins.includes(origin);

// Initialize Socket.IO
const io = socketIo(server, {
  cors: {
    origin: (origin, callback) => {
      callback(null, isAllowedOrigin(origin));
    },
    credentials: true,
    methods: ["GET", "POST"],
  },
});

// Socket.IO connection handling
io.on("connection", (socket) => {
  logger.info("User connected:", { socketId: socket.id });

  socket.on("join-trip", (tripId) => {
    socket.join(`trip-${tripId}`);
    logger.info("User joined trip room:", { socketId: socket.id, tripId });
  });

  socket.on("leave-trip", (tripId) => {
    socket.leave(`trip-${tripId}`);
    logger.info("User left trip room:", { socketId: socket.id, tripId });
  });

  socket.on("trip-update", (data) => {
    socket.to(`trip-${data.tripId}`).emit("trip-updated", data);
    logger.info("Trip update broadcasted:", {
      tripId: data.tripId,
      type: data.type,
    });
  });

  socket.on("disconnect", () => {
    logger.info("User disconnected:", { socketId: socket.id });
  });
});

// Make io available to routes
app.set("io", io);

// HTTP request logging
app.use(morganLogger);
app.use(requestLogger);

// Security middleware
security(app);

// Compression middleware
app.use(compression());

// Import routes
const authRoutes = require("./routes/authNew");
const userRoutes = require("./routes/users");
const tripRoutes = require("./routes/trips");
const mapRoutes = require("./routes/maps");
const aiRoutes = require("./routes/ai");

// Enhanced CORS configuration
const corsOptions = {
  origin: (origin, callback) => {
    if (isAllowedOrigin(origin)) {
      return callback(null, true);
    }
    return callback(new Error("Origin not allowed by CORS"));
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
  optionsSuccessStatus: 200,
};

app.use(cors(corsOptions));

// Body parsing middleware with enhanced security
app.use(
  express.json({
    limit: "10mb",
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: "10mb" }));
app.use(cookieParser()); // Parse cookies for refresh tokens

// Trust proxy - enable for both development and production
// This is required for rate limiting to work properly with X-Forwarded-For headers
app.set("trust proxy", 1);

// Static files with security headers
app.use(
  "/uploads",
  express.static("uploads", {
    setHeaders: (res) => {
      res.set("X-Content-Type-Options", "nosniff");
      res.set("Cache-Control", "public, max-age=31536000");
    },
  })
);

// Health check endpoint
app.get("/api/health", (req, res) => {
  const databaseReady = mongoose.connection.readyState === 1;
  const statusCode = databaseReady || process.env.NODE_ENV !== "production" ? 200 : 503;

  res.status(statusCode).json({
    status: statusCode === 200 ? "OK" : "Unavailable",
    message: statusCode === 200
      ? "AI Trip Planner API is running"
      : "Database is unavailable",
    timestamp: new Date().toISOString(),
    version: process.env.npm_package_version || "1.0.0",
    environment: process.env.NODE_ENV,
    database:
      mongoose.connection.readyState === 1
        ? "connected"
        : mongoose.connection.readyState === 2
          ? "connecting"
          : "disconnected",
  });
});

// API routes with specific rate limiting
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/trips", tripRoutes);
app.use("/api/maps", mapRoutes);
app.use("/api/ai", aiRoutes);

// Enhanced error handling middleware
app.use(errorLogger);
app.use((err, req, res, _next) => {
  if (res.headersSent) {
    return _next(err);
  }

  const errorId = crypto.randomBytes(12).toString("hex");

  logger.error("Application error:", {
    errorId,
    message: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method,
    ip: req.ip,
    userAgent: req.get("User-Agent"),
    body: req.body,
    params: req.params,
    query: req.query,
    user: req.user?.id,
  });

  // Handle specific error types
  if (err.name === "ValidationError") {
    return res.status(400).json({
      success: false,
      message: "Validation error",
      errors: Object.values(err.errors).map((e) => e.message),
      errorId,
    });
  }

  if (err.name === "CastError") {
    return res.status(400).json({
      success: false,
      message: "Invalid ID format",
      errorId,
    });
  }

  if (err.code === 11000) {
    return res.status(400).json({
      success: false,
      message: "Duplicate field value",
      errorId,
    });
  }

  if (err.name === "JsonWebTokenError") {
    return res.status(401).json({
      success: false,
      message: "Invalid token",
      errorId,
    });
  }

  if (err.name === "TokenExpiredError") {
    return res.status(401).json({
      success: false,
      message: "Token expired",
      errorId,
    });
  }

  // Default error response
  res.status(err.statusCode || 500).json({
    success: false,
    message:
      process.env.NODE_ENV === "production"
        ? "Internal server error"
        : err.message,
    errorId,
    ...(process.env.NODE_ENV === "development" && { stack: err.stack }),
  });
});

// Serve static assets in production
if (process.env.NODE_ENV === "production") {
  app.use(express.static(clientBuildPath));
}

// 404 handler
app.use((req, res) => {
  // Return 404 for API routes or if not in production
  if (
    req.originalUrl.startsWith("/api") ||
    process.env.NODE_ENV !== "production"
  ) {
    logger.warn("Route not found:", {
      url: req.originalUrl,
      method: req.method,
      ip: req.ip,
    });

    return res.status(404).json({
      success: false,
      message: "Route not found",
      path: req.originalUrl,
    });
  }

  // Serve React app for all other routes in production
  res.sendFile(path.resolve(clientBuildPath, "index.html"));
});

// MongoDB connection with enhanced options
const connectDB = async () => {
  const mongoOptions = {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 45000,
    bufferCommands: false,
  };

  const mongoURI =
    process.env.NODE_ENV === "production"
      ? process.env.MONGODB_URI_PROD || process.env.MONGODB_URI
      : process.env.MONGODB_URI || process.env.MONGODB_URI_PROD;

  if (!mongoURI) {
    throw new Error("MongoDB URI not configured");
  }

  const conn = await mongoose.connect(mongoURI, mongoOptions);

  logger.info("MongoDB connected successfully:", {
    host: conn.connection.host,
    database: conn.connection.name,
    readyState: conn.connection.readyState,
  });

  mongoose.connection.on("error", (err) => {
    logger.error("MongoDB connection error:", err);
  });

  mongoose.connection.on("disconnected", () => {
    logger.warn("MongoDB disconnected");
  });

  mongoose.connection.on("reconnected", () => {
    logger.info("MongoDB reconnected");
  });
};

// Graceful shutdown handling
let isShuttingDown = false;

const gracefulShutdown = async (signal) => {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;

  logger.info(`Received ${signal}, shutting down gracefully`);

  const forceExitTimer = setTimeout(() => {
    logger.error("Graceful shutdown timed out");
    process.exit(1);
  }, shutdownTimeout);
  forceExitTimer.unref();

  try {
    await new Promise((resolve) => {
      server.close((error) => {
        if (error) {
          logger.error("HTTP server close error:", error);
        } else {
          logger.info("HTTP server closed");
        }
        resolve();
      });
    });

    await new Promise((resolve) => {
      io.close((error) => {
        if (error) {
          logger.error("Socket.IO close error:", error);
        } else {
          logger.info("Socket.IO server closed");
        }
        resolve();
      });
    });

    if (mongoose.connection.readyState !== 0) {
      await mongoose.connection.close();
      logger.info("MongoDB connection closed");
    }

    process.exit(0);
  } catch (error) {
    logger.error("Error during graceful shutdown:", error);
    process.exit(1);
  }
};

// Handle shutdown signals
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Handle uncaught exceptions
process.on("uncaughtException", (err) => {
  logger.error("Uncaught Exception:", err);
  gracefulShutdown("uncaughtException").catch(() => process.exit(1));
});

process.on("unhandledRejection", (reason) => {
  logger.error("Unhandled Rejection:", reason);
  gracefulShutdown("unhandledRejection").catch(() => process.exit(1));
});

// Start server
const PORT = Number.parseInt(process.env.PORT || "5000", 10);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error(`Invalid PORT: ${process.env.PORT}`);
}

const startServer = async () => {
  try {
    try {
      await connectDB();
    } catch (mongoError) {
      if (process.env.NODE_ENV === "production") {
        throw mongoError;
      }
      logger.warn("MongoDB connection failed; continuing in development:", {
        message: mongoError.message,
      });
    }

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(PORT, () => {
        server.off("error", reject);
        logger.info("Server started", {
          port: PORT,
          environment: process.env.NODE_ENV || "development",
          api: `http://localhost:${PORT}/api`,
          health: `http://localhost:${PORT}/api/health`,
        });
        resolve();
      });
    });
  } catch (error) {
    logger.error("Failed to start server:", error);
    throw error;
  }
};

if (require.main === module) {
  startServer().catch((error) => {
    logger.error("Startup error:", error);
    process.exit(1);
  });
}

app.startServer = startServer;
app.server = server;

module.exports = app;
