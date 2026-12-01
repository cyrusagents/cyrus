import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

/**
 * Minimal JSON-RPC 2.0 peer over newline-delimited JSON, which is the ACP
 * stdio transport. Handles request/response correlation, notifications, and
 * requests initiated by the remote side (ACP agents call back into the client
 * for permissions, file system and terminal operations).
 */

export type JsonRpcId = number | string;

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export class JsonRpcError extends Error {
	readonly code: number;
	readonly data?: unknown;

	constructor(error: JsonRpcErrorObject) {
		super(error.message);
		this.name = "JsonRpcError";
		this.code = error.code;
		this.data = error.data;
	}
}

/** Standard JSON-RPC error codes. */
export const JSON_RPC_METHOD_NOT_FOUND = -32601;
export const JSON_RPC_INTERNAL_ERROR = -32603;

export type RequestHandler = (
	method: string,
	params: unknown,
) => Promise<unknown>;
export type NotificationHandler = (method: string, params: unknown) => void;

interface PendingRequest {
	method: string;
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
}

export interface JsonRpcConnectionOptions {
	input: Readable;
	output: Writable;
	onRequest: RequestHandler;
	onNotification: NotificationHandler;
	/**
	 * Close (reject pending requests) when the input stream ends. Process
	 * owners that report a richer exit reason can disable this and call
	 * `close()` themselves. Default true.
	 */
	closeOnInputEnd?: boolean;
	/** Called after the answer to an inbound request has been written. */
	onResponded?: (method: string) => void;
	/** Every raw line in either direction (diagnostics / transcripts). */
	onTrace?: (direction: "in" | "out", message: unknown) => void;
}

export class JsonRpcConnection {
	private nextId = 1;
	private readonly pending = new Map<JsonRpcId, PendingRequest>();
	private closedError: Error | null = null;

	constructor(private readonly options: JsonRpcConnectionOptions) {
		const lines = createInterface({ input: options.input });
		lines.on("line", (line) => this.handleLine(line));
		lines.on("close", () => {
			if (options.closeOnInputEnd !== false) {
				this.close(new Error("ACP agent closed its output stream"));
			}
		});
	}

	/** Send a request and resolve with its result (rejects on error/close). */
	request<T = unknown>(method: string, params?: unknown): Promise<T> {
		if (this.closedError) return Promise.reject(this.closedError);
		const id = this.nextId++;
		return new Promise<T>((resolve, reject) => {
			this.pending.set(id, {
				method,
				resolve: resolve as (value: unknown) => void,
				reject,
			});
			this.write({ jsonrpc: "2.0", id, method, params });
		});
	}

	notify(method: string, params?: unknown): void {
		if (this.closedError) return;
		this.write({ jsonrpc: "2.0", method, params });
	}

	/** Reject all in-flight requests; further calls fail fast. */
	close(error: Error): void {
		if (this.closedError) return;
		this.closedError = error;
		for (const [, pending] of this.pending) {
			pending.reject(error);
		}
		this.pending.clear();
	}

	get isClosed(): boolean {
		return this.closedError !== null;
	}

	private write(message: Record<string, unknown>): void {
		this.options.onTrace?.("out", message);
		const output = this.options.output;
		if (output.destroyed || !output.writable) return;
		output.write(`${JSON.stringify(message)}\n`);
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			// Agents may log to stdout by mistake; ignore non-JSON lines.
			this.options.onTrace?.("in", { nonJson: trimmed.slice(0, 500) });
			return;
		}
		this.options.onTrace?.("in", message);

		const hasId = message.id !== undefined && message.id !== null;
		const method = typeof message.method === "string" ? message.method : null;

		if (method && hasId) {
			void this.respondToRequest(
				message.id as JsonRpcId,
				method,
				message.params,
			);
			return;
		}
		if (method) {
			this.options.onNotification(method, message.params);
			return;
		}
		if (hasId) {
			const pending = this.pending.get(message.id as JsonRpcId);
			if (!pending) return;
			this.pending.delete(message.id as JsonRpcId);
			if (message.error && typeof message.error === "object") {
				pending.reject(new JsonRpcError(message.error as JsonRpcErrorObject));
			} else {
				pending.resolve(message.result);
			}
		}
	}

	private async respondToRequest(
		id: JsonRpcId,
		method: string,
		params: unknown,
	): Promise<void> {
		try {
			const result = await this.options.onRequest(method, params);
			this.write({ jsonrpc: "2.0", id, result: result ?? null });
		} catch (error) {
			const rpcError =
				error instanceof JsonRpcError
					? { code: error.code, message: error.message, data: error.data }
					: {
							code: JSON_RPC_INTERNAL_ERROR,
							message: error instanceof Error ? error.message : String(error),
						};
			this.write({ jsonrpc: "2.0", id, error: rpcError });
		} finally {
			this.options.onResponded?.(method);
		}
	}
}
