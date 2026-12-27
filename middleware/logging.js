require("dotenv").config();
const winston = require("winston");
const morgan = require("morgan");

const NODE_ENV = process.env.NODE_ENV || "development";
const configuredLevel = process.env.LOG_LEVEL || "info";
const validLevels = new Set(["error", "warn", "info", "http", "verbose", "debug", "silly"]);
const logLevel = validLevels.has(configuredLevel) ? configuredLevel : "info";

const sensitiveKeys =
  /(?:authorization|cookie|password|passcode|secret|refresh.?token|access.?token|api.?key|credit.?card|card.?number|cvv|pin)/i;

const redactSensitiveData = (value, seen = new WeakSet()) => {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value !== "object") {
    return value;
  }

  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item, seen));
  }

  const redacted = {};
  for (const [key, item] of Object.entries(value)) {
    redacted[key] = sensitiveKeys.test(key)
      ? "[REDACTED]"
      : redactSensitiveData(item, seen);
  }
  return redacted;
};

const normalizeError = (error) => {
  if (!error) {
    return null;
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      code: error.code,
      statusCode: error.statusCode,
    };
  }
  if (typeof error === "object") {
    return redactSensitiveData(error);
  }
  return { message: String(error) };
};

const safeStringify = (value) => {
  try {
    const serialized = JSON.stringify(redactSensitiveData(value));
    return serialized === undefined ? "[Unable to serialize]" : serialized;
  } catch (_error) {
    return "[Unable to serialize]";
  }
};

// Winston logger configuration
const logger = winston.createLogger({
  level: logLevel,
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  transports: [
    new winston.transports.Console({
      format:
        NODE_ENV === "production"
          ? winston.format.json()
          : winston.format.combine(
              winston.format.colorize(),
              winston.format.simple()
            ),
    }),
  ],
});

// Optional external logging. The server only enables it when both packages and
// the token are available, and never crashes if either is unavailable.
if (NODE_ENV === "production" && process.env.LOGTAIL_TOKEN) {
  try {
    const { Logtail } = require("@logtail/node");
    const { LogtailTransport } = require("@logtail/winston");

    const logtail = new Logtail(process.env.LOGTAIL_TOKEN);
    logger.add(
      new LogtailTransport(logtail, {
        level: logLevel,
      })
    );
  } catch (error) {
    logger.warn("External Logtail logging could not be initialized", {
      error: normalizeError(error),
    });
  }
}

// Morgan HTTP request logging
const morganFormat = (_tokens, req, res) =>
  JSON.stringify({
    type: "http",
    method: req.method,
    url: req.path,
    status: res.statusCode,
    ip: req.ip,
  });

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
  },
  skip: (req) => {
    // Skip logging for health check endpoints
    return req.url === "/api/health" || req.url === "/favicon.ico";
  },
});

const errorLogger = (err, req, res, next) => {
  const errorInfo = {
    error: normalizeError(err),
    url: req.url,
    method: req.method,
    ip: req.ip,
    userAgent: req.get("User-Agent"),
    timestamp: new Date().toISOString(),
    body: redactSensitiveData(req.body),
    params: redactSensitiveData(req.params),
    query: redactSensitiveData(req.query),
  };

  // Log user ID if available
  if (req.user) {
    errorInfo.userId =
      typeof req.user.id === "string"
        ? req.user.id
        : req.user.id?.toString();
  }

  logger.error("Unhandled error:", errorInfo);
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
      url: req.path || req.url.split("?")[0],
      status: res.statusCode,
      durationMs: duration,
      ip: req.ip,
      userAgent: req.get("User-Agent"),
      timestamp: new Date().toISOString(),
    };

    if (req.user) {
      logData.userId =
        typeof req.user.id === "string"
          ? req.user.id
          : req.user.id?.toString();
    }

    // Log slow requests
    if (duration > 1000) {
      logger.warn("Slow request detected:", logData);
    } else {
      logger.info("Request completed:", logData);
    }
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
      query: safeStringify(query),
      durationMs: Number.isFinite(duration) ? duration : null,
      timestamp: new Date().toISOString(),
    });
  },

  logSlowQuery: (collection, operation, query, duration) => {
    logger.warn("Slow database query", {
      collection,
      operation,
      query: safeStringify(query),
      durationMs: Number.isFinite(duration) ? duration : null,
      timestamp: new Date().toISOString(),
    });
  },
};

const aiLogger = {
  logRequest: (model, prompt, tokens, duration, cost) => {
    logger.info("AI request", {
      model,
      promptLength: typeof prompt === "string" ? prompt.length : 0,
      tokens,
      durationMs: Number.isFinite(duration) ? duration : null,
      estimatedCost: cost,
    });
  },

  logError: (model, prompt, error) => {
    logger.error("AI request failed", {
      model,
      promptLength: typeof prompt === "string" ? prompt.length : 0,
      error: normalizeError(error),
      timestamp: new Date().toISOString(),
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
  redactSensitiveData,
  normalizeError,
};
