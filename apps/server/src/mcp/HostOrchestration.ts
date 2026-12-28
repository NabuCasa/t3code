import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as Http from "./McpHttpServer.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as ToolFailures from "./ToolFailures.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { HostOrchestration } from "./SharedMcpHost.ts";

// Only these registrations exist on the private transport, even for direct tools/call.
const routes = Http.layerMcpTransport(
  Layer.merge(
    Http.toolkitRegistration(OrchestratorToolkit, OrchestratorHandlers.layer, [
      "orchestrator_capabilities",
      "t3_environment_links",
      "t3_thread_list",
      "t3_thread_read",
      "t3_thread_wait",
      "t3_thread_send",
    ]).pipe(
      Layer.provide(OrchestratorMcpService.layer),
      Layer.provide(ThreadMetadataMcpService.layer),
    ),
    Http.toolkitRegistration(ProjectToolkit, ProjectHandlers.layer, [
      "t3_project_list",
      "t3_thread_launch",
    ]),
  ).pipe(Layer.provide(ToolFailures.layer)),
);

export const layer = Layer.effect(
  HostOrchestration,
  Effect.gen(function* () {
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    // A separate in-process router. Its caller is authenticated by the approved
    // pipe, never by a bearer token on the desktop's public HTTP listener.
    const services =
      yield* Effect.context<Exclude<Layer.Services<typeof routes>, HttpRouter.HttpRouter>>();
    const privateServices = services.pipe(
      Context.omit(HttpRouter.HttpRouter, SessionStore.SessionStore),
    );
    const open = (id: string, access: RuntimeMode = "approval-required") =>
      HttpRouter.toWebHandler(
        routes.pipe(
          Layer.provide(
            Layer.succeed(Http.McpClientAuthenticator, {
              authenticate: Effect.fn("HostOrchestration.authenticate")((request) =>
                Effect.map(Clock.currentTimeMillis, (issuedAt) => {
                  const sessionId = "guest:" + id + ":" + request.headers.authorization?.slice(7);
                  return {
                    environmentId,
                    issuedAt,
                    thread: undefined,
                    requestNamespace: sessionId,
                    capabilities: new Set(["orchestration"] as const),
                    client: {
                      sessionId,
                      label: "Trusted guest",
                      access,
                    },
                  };
                }),
              ),
            }),
          ),
          Layer.provide(Layer.succeedContext(privateServices)),
        ),
        { disableLogger: true },
      );
    return { pin: "orchestration-v1:" + environmentId, open };
  }),
);
