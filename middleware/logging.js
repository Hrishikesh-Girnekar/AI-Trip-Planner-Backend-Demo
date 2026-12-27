const winston = require("winston");
const morgan = require("morgan");

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || "info",
  defaultMeta: { service: "ai-trip-planner" },
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format: winston.format.combine(
        winston.format.colorize(),
        winston.format.simple()
      ),
    }),
  ],
});

// Logtail is optional. A configured token must not prevent the app from starting
// when the optional transport packages have not been installed.
if (process.env.NODE_ENV === "production" && process.env.LOGTAIL_TOKEN) {
  try {
    const { Logtail } = require("@logtail/node");
    const { LogtailTransport } = require("@logtail/winston");
    const logtail = new Logtail(process.env.LOGTAIL_TOKEN);
    logger.add(new LogtailTransport(logtail, { level: "info" }));
  } catch (error) {
    logger.warn("Logtail transport is unavailable; using console logging", {
      error: error.message,
    });
  }
}

const getRequestPath = (req) => {
  const rawUrl = req.originalUrl || req.url || "";
  try {
    return new URL(rawUrl, "http://localhost").pathname;
  } catch {
    return rawUrl.split("?", 1)[0];
  }
};

// Do not put query-string values in logs; they can contain credentials or tokens.
morgan.token("safe-url", getRequestPath);
const morganLogger = morgan(
  process.env.NODE_ENV === "production"
    ? ':remote-addr - :method :safe-url :status :response-time ms'
    : ':method :safe-url :status :response-time ms',
  {
    stream: {
      write: (message) => logger.info(message.trim(), { type: "http" }),
    },
    skip: (req) => getRequestPath(req) === "/api/health" || getRequestPath(req) === "/favicon.ico",
  }
);

const errorLogger = (err, req, res, next) => {
  logger.error("Unhandled error", {
    message: err?.message || String(err),
    ...(err?.stack && { stack: err.stack }),
    path: getRequestPath(req),
    method: req.method,
    ip: req.ip,
    userAgent: req.get?.("User-Agent"),
    userId: req.user?.id,
  });
  next(err);
};

// Morgan logs every completed request. This middleware adds context for slow ones
// without writing a duplicate log line for every request.
const requestLogger = (req, res, next) => {
  const start = Date.now();
  res.on("finish", () => {
    const durationMs = Date.now() - start;
    if (durationMs <= 1000) return;

    logger.warn("Slow request detected", {
      method: req.method,
      path: getRequestPath(req),
      status: res.statusCode,
      durationMs,
      ip: req.ip,
      userAgent: req.get?.("User-Agent"),
      userId: req.user?.id,
    });
  });
  next();
};

const serializeForLog = (value) => {
  const seen = new WeakSet();
  try {
    const serialized = JSON.stringify(value, (key, item) => {
      if (/password|token|secret|authorization|cookie/i.test(key)) {
        return "[REDACTED]";
      }
      if (item && typeof item === "object") {
        if (seen.has(item)) return "[Circular]";
        seen.add(item);
      }
      return item;
    });
    return serialized ?? String(value);
  } catch {
    return "[Unserializable]";
  }
};

const formatDuration = (duration) => {
  const value = Number(duration);
  return Number.isFinite(value) ? `${value}ms` : "unknown";
};

const dbLogger = {
  logQuery: (collection, operation, query, duration) => {
    logger.info("Database operation", {
      collection,
      operation,
      query: serializeForLog(query),
      duration: formatDuration(duration),
    });
  },

  logSlowQuery: (collection, operation, query, duration) => {
    logger.warn("Slow database query", {
      collection,
      operation,
      query: serializeForLog(query),
      duration: formatDuration(duration),
    });
  },
};

const aiLogger = {
  logRequest: (model, prompt, tokens, duration, cost) => {
    logger.info("AI request", {
      model,
      promptLength: typeof prompt === "string" ? prompt.length : 0,
      tokens,
      duration: formatDuration(duration),
      estimatedCost: cost,
    });
  },

  logError: (model, prompt, error) => {
    logger.error("AI request failed", {
      model,
      promptLength: typeof prompt === "string" ? prompt.length : 0,
      error: error?.message || String(error),
    });
  },
};

module.exports = {
  logger,
  morganLogger,
  errorLogger,
  requestLogger,
  dbLogger,
  aiLogger,
};
