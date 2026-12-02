import { timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { createLogger, type ILogger } from "cyrus-core";
import type { FastifyReply, FastifyRequest } from "fastify";
import { isPullRequestComment } from "./azure-devops-webhook-utils.js";
import type {
	AzureDevOpsEventTransportConfig,
	AzureDevOpsEventTransportEvents,
	AzureDevOpsPrCommentPayload,
} from "./types.js";

export const AZURE_DEVOPS_WEBHOOK_PATH = "/azure-devops-webhook";
const SECRET_HEADER = "x-cyrus-webhook-secret";

export declare interface AzureDevOpsEventTransport {
	on<K extends keyof AzureDevOpsEventTransportEvents>(
		event: K,
		listener: AzureDevOpsEventTransportEvents[K],
	): this;
	emit<K extends keyof AzureDevOpsEventTransportEvents>(
		event: K,
		...args: Parameters<AzureDevOpsEventTransportEvents[K]>
	): boolean;
}

/**
 * Receives Azure DevOps service hook deliveries ("Pull request commented
 * on") on POST /azure-devops-webhook. The service hook must send the shared
 * secret in the X-Cyrus-Webhook-Secret header.
 */
export class AzureDevOpsEventTransport extends EventEmitter {
	private config: AzureDevOpsEventTransportConfig;
	private logger: ILogger;

	constructor(config: AzureDevOpsEventTransportConfig, logger?: ILogger) {
		super();
		this.config = config;
		this.logger =
			logger ?? createLogger({ component: "AzureDevOpsEventTransport" });
	}

	register(): void {
		this.config.fastifyServer.post(
			AZURE_DEVOPS_WEBHOOK_PATH,
			async (request: FastifyRequest, reply: FastifyReply) => {
				try {
					this.handle(request, reply);
				} catch (error) {
					const err = new Error("Azure DevOps webhook error", { cause: error });
					this.logger.error("Azure DevOps webhook error", err);
					this.emit("error", err);
					reply.code(500).send({ error: "Internal server error" });
				}
			},
		);
		this.logger.info(`Registered POST ${AZURE_DEVOPS_WEBHOOK_PATH} endpoint`);
	}

	private handle(request: FastifyRequest, reply: FastifyReply): void {
		const header = request.headers[SECRET_HEADER];
		const provided = typeof header === "string" ? header : "";
		if (!provided || !secretsMatch(provided, this.config.secret)) {
			reply.code(401).send({ error: "Invalid webhook secret" });
			return;
		}

		const body = request.body;
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			reply.code(400).send({ error: "Invalid payload" });
			return;
		}

		reply.code(200).send({ success: true });

		const payload = body as AzureDevOpsPrCommentPayload;
		if (!isPullRequestComment(payload)) {
			this.logger.debug(
				`Ignoring Azure DevOps event type: ${String(payload.eventType).slice(0, 100)}`,
			);
			return;
		}
		this.emit("event", payload);
	}
}

function secretsMatch(provided: string, expected: string): boolean {
	const a = Buffer.from(provided);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}
