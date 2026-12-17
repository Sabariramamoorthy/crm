import {
	createPrivateKey,
	createPublicKey,
	type KeyObject,
	sign,
} from "node:crypto";
import { apiUrl } from "@crm/auth/env";
import { isWorkspaceAdmin, workspaceRoleOf } from "@crm/auth/organization";
import { ForbiddenException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import type { EnvironmentVariables } from "../config/env.validation";
import type { SignalsStatus, SignalsToken } from "./signals.contracts";
import { SIGNALS } from "./signals-config";

type Algorithm = "EdDSA" | "ES256" | "RS256";

type SigningKey = {
	algorithm: Algorithm;
	privateKey: KeyObject;
	publicKey: string;
};

type TokenUser = { id: string; email?: string | null; name?: string | null };

type TokenHeader = { alg: Algorithm; typ: "JWT" };

type TokenClaims = {
	iss: string;
	aud: string;
	sub: string;
	role: "admin" | "member";
	iat: number;
	exp: number;
	email?: string;
	name?: string;
};

const NOT_CONFIGURED: SignalsToken = {
	configured: false,
	token: null,
	url: null,
	expiresAt: null,
};

function algorithmOf(key: KeyObject): Algorithm | null {
	if (key.asymmetricKeyType === "ed25519") return "EdDSA";
	if (key.asymmetricKeyType === "rsa") return "RS256";
	if (
		key.asymmetricKeyType === "ec" &&
		key.asymmetricKeyDetails?.namedCurve === "prime256v1"
	) {
		return "ES256";
	}

	return null;
}

function pemOf(value: string): string {
	const text = value.trim();
	if (text.includes("BEGIN")) return text.replaceAll("\\n", "\n");

	return Buffer.from(text, "base64").toString("utf8");
}

function encode(value: TokenHeader | TokenClaims): string {
	return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signatureOf(key: SigningKey, payload: string): Buffer {
	const data = Buffer.from(payload);

	if (key.algorithm === "EdDSA") return sign(null, data, key.privateKey);
	if (key.algorithm === "RS256") return sign("sha256", data, key.privateKey);

	return sign("sha256", data, {
		key: key.privateKey,
		dsaEncoding: "ieee-p1363",
	});
}

@Injectable()
export class SignalsTokenService {
	private readonly logger = new Logger(SignalsTokenService.name);
	private readonly url: string | null;
	private readonly issuer: string;
	private readonly receivesEvents: boolean;
	private readonly key: SigningKey | null;

	constructor(config: ConfigService<EnvironmentVariables, true>) {
		this.url = config.get("SIGNALS_URL", { infer: true })?.trim() || null;
		this.issuer =
			config.get("SIGNALS_ISSUER", { infer: true })?.trim() || apiUrl;
		this.receivesEvents = Boolean(
			config.get("SIGNALS_WEBHOOK_SECRET", { infer: true })?.trim(),
		);
		this.key = this.load(
			config.get("SIGNALS_PRIVATE_KEY", { infer: true })?.trim(),
		);
	}

	status(): SignalsStatus {
		return {
			receivesEvents: this.receivesEvents,
			issuesTokens: this.key !== null && this.url !== null,
			url: this.url,
			issuer: this.key ? this.issuer : null,
			algorithm: this.key?.algorithm ?? null,
			publicKey: this.key?.publicKey ?? null,
		};
	}

	async issue(user: TokenUser, now: Date = new Date()): Promise<SignalsToken> {
		if (!this.key || !this.url) return NOT_CONFIGURED;

		const role = await workspaceRoleOf(user.id);

		if (!role) {
			throw new ForbiddenException("You are not a member of this workspace.");
		}

		const issuedAt = Math.floor(now.getTime() / SIGNALS.token.secondMs);
		const expiresAt = issuedAt + SIGNALS.token.ttlSeconds;
		const payload = [
			encode({ alg: this.key.algorithm, typ: "JWT" }),
			encode({
				iss: this.issuer,
				aud: SIGNALS.token.audience,
				sub: user.id,
				role: isWorkspaceAdmin(role) ? "admin" : "member",
				iat: issuedAt,
				exp: expiresAt,
				email: user.email || undefined,
				name: user.name || undefined,
			}),
		].join(".");

		const signature = signatureOf(this.key, payload).toString("base64url");

		this.logger.log({ message: "Signals token issued", userId: user.id });

		return {
			configured: true,
			token: `${payload}.${signature}`,
			url: this.url,
			expiresAt: new Date(expiresAt * SIGNALS.token.secondMs).toISOString(),
		};
	}

	private load(value: string | undefined): SigningKey | null {
		if (!value) return null;

		try {
			const privateKey = createPrivateKey(pemOf(value));
			const algorithm = algorithmOf(privateKey);

			if (!algorithm) {
				this.logger.warn({
					message:
						"SIGNALS_PRIVATE_KEY is not an Ed25519, P-256 or RSA key. Opening Signals is off.",
				});
				return null;
			}

			return {
				algorithm,
				privateKey,
				publicKey: createPublicKey(privateKey)
					.export({ type: "spki", format: "pem" })
					.toString(),
			};
		} catch {
			this.logger.warn({
				message: "SIGNALS_PRIVATE_KEY cannot be read. Opening Signals is off.",
			});
			return null;
		}
	}
}
