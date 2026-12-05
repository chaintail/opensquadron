import type { ApiError } from "@opensquadron/contracts";
import type { ErrorRequestHandler, RequestHandler } from "express";
import "./test-offline-guard.ts";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const notFound: RequestHandler = (_req, _res, next) => {
  next(new HttpError(404, "NOT_FOUND", "This route is unavailable."));
};

export const errorHandler: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) { next(error); return; }
  const parser = error as { type?: string; status?: number } | null;
  let status = 500;
  let code = "INTERNAL_ERROR";
  let message = "The request could not be completed.";
  if (error instanceof HttpError) {
    ({ status, code, message } = error);
  } else if (parser?.type === "entity.too.large") {
    status = 413; code = "BODY_TOO_LARGE"; message = "The request body is too large.";
  } else if (parser?.status && parser.status >= 400 && parser.status < 500) {
    status = parser.status; code = "INVALID_REQUEST"; message = "The request body is invalid.";
  }
  if (status === 401) res.setHeader("WWW-Authenticate", "Bearer");
  res.status(status).json({ error: { code, message } } satisfies ApiError);
};
