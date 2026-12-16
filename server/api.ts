import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { createServer, STATUS_CODES } from "node:http";
import { registerRoutes } from "./routes";

const logRequest: RequestHandler = (req, res, next) => {
  const start = performance.now();
  res.once("close", () => {
    // Only the registered template is safe. Parser errors have no matched route.
    const path = req.route?.path;
    const route = typeof path === "string" && path.startsWith("/api/") ? path : "/api/*";
    const duration = Math.round(performance.now() - start);
    const status = res.writableFinished ? res.statusCode : "aborted";
    const line = `${new Date().toISOString()} [express] ${req.method} ${route} ${status} in ${duration}ms`;
    if (status === "aborted" || status >= 500) console.error(line);
    else console.log(line);
  });
  next();
};

const handleError: ErrorRequestHandler = (err, _req, res, _next) => {
  // Passing a raw error to Express's default handler can log the stack and data.
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const code = err?.status ?? err?.statusCode;
  const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : 500;
  res.status(status).json({ message: STATUS_CODES[status] ?? "Request failed" });
};

export async function createApiServer() {
  const app = express();
  const httpServer = createServer(app);
  app.use("/api", logRequest);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  await registerRoutes(httpServer, app);
  app.use(handleError);
  return { app, httpServer };
}
