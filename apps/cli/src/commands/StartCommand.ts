import { getCyrusAppUrl } from "cyrus-cloudflare-tunnel-client";
import type { EdgeConfig } from "cyrus-core";
import { readPairingRecord } from "../services/PairingIdentity.js";
import {
	EXIT_ALREADY_RUNNING,
	EXIT_PAIRING_REVOKED,
	EXIT_PORT_IN_USE,
} from "../services/RuntimeState.js";
import { BaseCommand } from "./ICommand.js";

/**
 * Start command - main entry point for starting the edge worker
 */
export class StartCommand extends BaseCommand {
	async execute(_args: string[]): Promise<void> {
		// Never start on a pairing Hosted has confirmed revoked: the device must
		// be linked again (which rewrites pairing.json). Temporary Hosted
		// failures are recorded as "stale" and do not block.
		if (readPairingRecord(this.app.cyrusHome)?.status === "revoked") {
			this.logger.error(
				"Cyrus revoked this device's pairing. Link this device again to reconnect.",
			);
			process.exit(EXIT_PAIRING_REVOKED);
		}

		// One runtime per Cyrus home: a second one would run a second tunnel
		// connector with the same token and split webhook traffic.
		const lock = await this.app.runtimeState.acquire(this.app.version);
		if (!lock.acquired) {
			const who = lock.holder
				? ` (pid ${lock.holder.pid}, ${lock.holder.phase} since ${lock.holder.startedAt})`
				: "";
			this.logger.error(
				`Cyrus is already running for ${this.app.cyrusHome}${who}. Stop it before starting another.`,
			);
			process.exit(EXIT_ALREADY_RUNNING);
		}

		try {
			// Load edge configuration
			const edgeConfig = this.app.config.load();
			const repositories = edgeConfig.repositories || [];

			// Always start the EdgeWorker — it handles zero repos gracefully.
			// Webhook transports (Slack, GitHub) register regardless of repos
			// so URL verification and event reception work during onboarding.
			await this.app.worker.startEdgeWorker({
				repositories,
			});

			// Display server information
			const serverPort = this.app.worker.getServerPort();

			// Readiness: startup (server listen + tunnel connect, when
			// configured) has completed. Supervisors wait for this, not spawn.
			this.app.runtimeState.update({
				phase: "ready",
				serverPort,
				tunnel: process.env.CLOUDFLARE_TOKEN ? "connected" : "none",
			});

			this.logger.raw("");
			this.logger.divider(70);
			this.logger.info(`📌 Version: ${this.app.version}`);
			this.logger.info(`🔗 Server running on port ${serverPort}`);

			if (process.env.CLOUDFLARE_TOKEN) {
				this.logger.info("🌩️  Cloudflare tunnel: Active");
			}

			if (repositories.length > 0) {
				this.logger.info(`\n📦 Managing ${repositories.length} repositories:`);
				repositories.forEach((repo: EdgeConfig["repositories"][number]) => {
					this.logger.info(`   • ${repo.name} (${repo.repositoryPath})`);
				});
			} else {
				this.logger.info("\n⏸️  No repositories configured");
				this.logger.info("   Add one with: cyrus self-add-repo <git-url>");
			}
			this.logger.divider(70);

			// Setup signal handlers for graceful shutdown
			this.app.setupSignalHandlers();
		} catch (error: any) {
			this.logger.error(`Failed to start edge application: ${error.message}`);

			// Provide helpful error guidance
			if (error.message?.includes("CLOUDFLARE_TOKEN")) {
				this.logger.info("\n💡 Cloudflare tunnel requires:");
				this.logger.info("   - CLOUDFLARE_TOKEN environment variable");
				this.logger.info(
					`   - Get your token from: ${getCyrusAppUrl()}/onboarding`,
				);
			} else if (error.message?.includes("Failed to connect")) {
				this.logger.info("\n💡 Connection issues can occur when:");
				this.logger.info("   - Linear OAuth tokens have expired");
				this.logger.info("   - The Linear API is temporarily unavailable");
				this.logger.info("   - Your network connection is having issues");
			}

			// Port conflicts (full or partial localhost bind) fail closed before
			// the tunnel starts; a distinct code tells supervisors not to retry.
			const portInUse =
				error?.code === "EADDRINUSE" ||
				/EADDRINUSE|Is port \d+ in use/i.test(error?.message ?? "");
			if (portInUse && error?.name !== "PortInUseError") {
				this.logger.error(
					`Port ${this.app.worker.getServerPort()} is already in use. Quit the app using it, or set CYRUS_SERVER_PORT to a free port.`,
				);
			}
			await this.app.shutdown(portInUse ? EXIT_PORT_IN_USE : 1);
		}
	}
}
