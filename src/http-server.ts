import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createOAuthMetadata,
  mcpAuthRouter,
  type AuthRouterOptions,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import express, { type Request, type Response } from "express";

import { createBearerAuth, createHostValidation } from "./auth.js";
import type { AppConfig } from "./config.js";
import { errorMessage } from "./errors.js";
import { createMcpServer, type McpServices } from "./mcp-server.js";
import { OAUTH_SCOPES, RemoteDevOAuthProvider } from "./oauth.js";

interface ActiveRequest {
  server: ReturnType<typeof createMcpServer>;
}

export interface RunningHttpServer {
  httpServer: HttpServer;
  close: () => Promise<void>;
}

function rpcError(response: Response, status: number, message: string): void {
  response.status(status).json({
    jsonrpc: "2.0",
    error: { code: -32000, message },
    id: null,
  });
}

function decodeFormComponent(value: string): string {
  const plusAsSpace = value.replaceAll("+", " ");
  try {
    return decodeURIComponent(plusAsSpace);
  } catch {
    return plusAsSpace;
  }
}

function parseBasicAuthHeader(
  headerValue: string | undefined,
): { clientId: string; clientSecret: string } | undefined {
  const match = headerValue?.match(/^Basic\s+(.+)$/i);
  if (!match?.[1]) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(match[1].trim(), "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const separator = decoded.indexOf(":");
  if (separator < 0) {
    return undefined;
  }
  return {
    clientId: decodeFormComponent(decoded.slice(0, separator)),
    clientSecret: decodeFormComponent(decoded.slice(separator + 1)),
  };
}

function authHeaderKind(headerValue: string | undefined): "basic" | "bearer" | "other" | "none" {
  if (!headerValue) {
    return "none";
  }
  if (/^Basic\s+/i.test(headerValue)) {
    return "basic";
  }
  if (/^Bearer\s+/i.test(headerValue)) {
    return "bearer";
  }
  return "other";
}

function isOAuthObservedPath(pathname: string): boolean {
  return (
    pathname === "/authorize" ||
    pathname === "/token" ||
    pathname === "/register" ||
    pathname === "/revoke" ||
    pathname.startsWith("/.well-known/oauth-")
  );
}

function stringField(source: unknown, key: string): string | undefined {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return undefined;
  }
  const value = (source as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function rpcMethod(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const method = (body as { method?: unknown }).method;
  return typeof method === "string" ? method : undefined;
}

function rpcToolName(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return undefined;
  }
  const params = (body as { params?: unknown }).params;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

export async function startHttpServer(
  config: AppConfig,
  services: McpServices,
): Promise<RunningHttpServer> {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxyHops > 0) {
    app.set("trust proxy", config.trustProxyHops);
  }
  app.use((request, response, next) => {
    const observedPath = request.originalUrl.split("?")[0] || request.path;
    const isMcp = request.path === config.endpoint;
    const isOAuth = isOAuthObservedPath(request.path);
    if (!isMcp && !isOAuth) {
      next();
      return;
    }
    const requestId = randomUUID();
    const startedAt = performance.now();
    let logged = false;
    let errorCode: string | undefined;
    let errorDescription: string | undefined;
    response.set("X-Request-Id", requestId);

    if (isOAuth) {
      const originalJson = response.json.bind(response);
      response.json = ((body: unknown) => {
        if (response.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
          errorCode = stringField(body, "error");
          errorDescription = stringField(body, "error_description");
        }
        return originalJson(body);
      }) as Response["json"];
    }

    const logCompletion = (outcome: "completed" | "aborted") => {
      if (logged) {
        return;
      }
      logged = true;
      if (isMcp) {
        console.log(
          JSON.stringify({
            event: "mcp_request",
            requestId,
            httpMethod: request.method,
            rpcMethod: rpcMethod(request.body),
            toolName: rpcToolName(request.body),
            status: response.statusCode,
            outcome,
            durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
          }),
        );
        return;
      }
      const queryOrBody = request.method === "GET" ? request.query : request.body;
      const locationHeader = response.getHeader("location");
      if (typeof locationHeader === "string") {
        try {
          const parsedLocation = new URL(locationHeader);
          errorCode ??= parsedLocation.searchParams.get("error") ?? undefined;
          errorDescription ??= parsedLocation.searchParams.get("error_description") ?? undefined;
        } catch {
          // Ignore non-URL Location values.
        }
      }
      console.log(
        JSON.stringify({
          event: "oauth_request",
          requestId,
          httpMethod: request.method,
          path: observedPath,
          status: response.statusCode,
          outcome,
          durationMs: Math.round((performance.now() - startedAt) * 10) / 10,
          authHeaderKind: authHeaderKind(request.header("authorization")),
          grantType: stringField(queryOrBody, "grant_type"),
          hasResource: Boolean(stringField(queryOrBody, "resource")),
          hasRedirectUri: Boolean(stringField(queryOrBody, "redirect_uri")),
          hasScope: Boolean(stringField(queryOrBody, "scope")),
          ...(errorCode ? { errorCode } : {}),
          ...(errorDescription ? { errorDescription } : {}),
        }),
      );
    };
    response.once("finish", () => logCompletion("completed"));
    response.once("close", () => {
      if (!response.writableEnded) {
        logCompletion("aborted");
      }
    });
    next();
  });
  app.use(createHostValidation(config));

  const activeRequests = new Set<ActiveRequest>();
  let activeMcpRequests = 0;
  const oauthProvider = config.oauthEnabled ? new RemoteDevOAuthProvider(config) : undefined;
  if (oauthProvider) {
    app.get("/.well-known/oauth-protected-resource", (_request, response) => {
      response.set("Access-Control-Allow-Origin", "*").json({
        resource: oauthProvider.resourceUrl.href,
        authorization_servers: [oauthProvider.issuerUrl.href],
        scopes_supported: [...OAUTH_SCOPES],
        bearer_methods_supported: ["header"],
        resource_name: "cokacremote",
      });
    });
    const oauthRouterOptions = {
      provider: oauthProvider,
      issuerUrl: oauthProvider.issuerUrl,
      resourceServerUrl: oauthProvider.resourceUrl,
      scopesSupported: [...OAUTH_SCOPES],
      resourceName: "cokacremote",
    } satisfies AuthRouterOptions;
    const oauthMetadata = {
      ...createOAuthMetadata(oauthRouterOptions),
      token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
      revocation_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic", "none"],
    };
    const issuerPath = oauthProvider.issuerUrl.pathname.replace(/\/$/, "");
    const oauthMetadataPath = `/.well-known/oauth-authorization-server${issuerPath}`;
    app.use((request, response, next) => {
      if (
        (request.method === "GET" || request.method === "HEAD") &&
        request.path === oauthMetadataPath
      ) {
        response.set("Access-Control-Allow-Origin", "*").json(oauthMetadata);
        return;
      }
      next();
    });
    const urlencodedParser = express.urlencoded({ extended: false });
    app.use(["/token", "/revoke"], urlencodedParser, (request, response, next) => {
      if (request.method !== "POST") {
        next();
        return;
      }
      const basic = parseBasicAuthHeader(request.header("authorization"));
      if (basic) {
        const body = (
          request.body && typeof request.body === "object" && !Array.isArray(request.body)
            ? request.body
            : {}
        ) as Record<string, unknown>;
        if (
          (typeof body.client_id === "string" && body.client_id !== basic.clientId) ||
          (typeof body.client_secret === "string" && body.client_secret !== basic.clientSecret)
        ) {
          response.status(400).json({
            error: "invalid_request",
            error_description: "Conflicting client credentials in Basic header and request body",
          });
          return;
        }
        body.client_id ??= basic.clientId;
        if (basic.clientSecret) {
          body.client_secret ??= basic.clientSecret;
        }
        request.body = body;
      }
      next();
    });
    app.use(mcpAuthRouter(oauthRouterOptions));
  }
  const authenticate = createBearerAuth(config, oauthProvider);
  const parseMcpJson = express.json({ limit: config.maxRequestBody });

  app.use(config.endpoint, (request, response, next) => {
    response.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers":
        "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    });
    if (request.method === "OPTIONS") {
      response.status(204).end();
      return;
    }
    next();
  });

  app.get("/health", (_request, response) => {
    response.json({
      status: "ok",
      service: "cokacremote",
      version: "0.1.0",
      transportMode: "stateless-json",
      activeMcpSessions: 0,
      activeMcpRequests,
      managedProcesses: services.processManager.list().length,
      unrestrictedHostAccess: true,
      oauthEnabled: config.oauthEnabled,
    });
  });

  const postHandler = async (request: Request, response: Response): Promise<void> => {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = createMcpServer(config, services);
    const activeRequest = { server };
    activeRequests.add(activeRequest);
    activeMcpRequests += 1;
    let closed = false;
    const closeRequest = async (): Promise<void> => {
      if (closed) {
        return;
      }
      closed = true;
      activeRequests.delete(activeRequest);
      activeMcpRequests = Math.max(0, activeMcpRequests - 1);
      await server.close().catch((error) => {
        console.error("Failed to close MCP request:", errorMessage(error));
      });
    };
    response.once("finish", () => void closeRequest());
    response.once("close", () => void closeRequest());
    try {
      transport.onerror = (error) => {
        console.error("MCP transport error:", errorMessage(error));
      };
      await server.connect(transport);
      await transport.handleRequest(request, response, request.body);
    } catch (error) {
      console.error("MCP POST failed:", errorMessage(error));
      if (!response.headersSent) {
        rpcError(response, 500, "Internal MCP server error");
      }
      await closeRequest();
    }
  };

  const methodNotAllowed = (_request: Request, response: Response): void => {
    response.set("Allow", "POST");
    rpcError(response, 405, "Stateless MCP accepts POST requests only");
  };

  app.post(
    config.endpoint,
    authenticate,
    parseMcpJson,
    (request, response) => {
      void postHandler(request, response);
    },
  );
  app.get(config.endpoint, authenticate, methodNotAllowed);
  app.delete(config.endpoint, authenticate, methodNotAllowed);

  app.use(
    (
      error: unknown,
      _request: Request,
      response: Response,
      _next: express.NextFunction,
    ) => {
      if (!response.headersSent) {
        rpcError(response, 400, `Invalid request body: ${errorMessage(error)}`);
      }
    },
  );

  const cleanupInterval = setInterval(() => {
    services.processManager.prune();
  }, Math.min(config.processRetentionMs, 60_000));
  cleanupInterval.unref();

  const httpServer = await new Promise<HttpServer>((resolve, reject) => {
    const listeningServer = app.listen(config.port, config.host, () => resolve(listeningServer));
    listeningServer.once("error", reject);
  });

  const close = async (): Promise<void> => {
    clearInterval(cleanupInterval);
    const requests = [...activeRequests];
    activeRequests.clear();
    activeMcpRequests = 0;
    await Promise.allSettled(requests.map((request) => request.server.close()));
    await services.processManager.shutdown();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
  };

  return { httpServer, close };
}
