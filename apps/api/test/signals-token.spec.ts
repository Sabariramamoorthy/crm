import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { WORKSPACE_ID } from "@crm/auth/organization";
import { db } from "@crm/db";
import type { ConfigService } from "@nestjs/config";
import type { EnvironmentVariables } from "../src/config/env.validation";
import { SIGNALS } from "../src/signals/signals-config";
import { SignalsTokenService } from "../src/signals/signals-token.service";

const suffix = process.env.TEST_RUN_ID ?? "signals-token-spec";
const adminId = `admin-${suffix}`;
const memberId = `member-${suffix}`;
const strangerId = `stranger-${suffix}`;
const url = "https://signals.example.test";
const issuer = "https://closer.example.test";

let madeWorkspace = false;

function service(env: Record<string, string>): SignalsTokenService {
	return new SignalsTokenService({
		get: (key: string) => env[key],
	} as unknown as ConfigService<EnvironmentVariables, true>);
}

function pem(type: "ed25519" | "ec" | "rsa"): string {
	const options = { type: "pkcs8", format: "pem" } as const;

	if (type === "ed25519") {
		return generateKeyPairSync("ed25519").privateKey.export(options).toString();
	}
	if (type === "ec") {
		return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
			.privateKey.export(options)
			.toString();
	}

	return generateKeyPairSync("rsa", { modulusLength: 2048 })
		.privateKey.export(options)
		.toString();
}

function decode(token: string) {
	const [header, claims, signature] = token.split(".");

	return {
		header: JSON.parse(Buffer.from(header ?? "", "base64url").toString()),
		claims: JSON.parse(Buffer.from(claims ?? "", "base64url").toString()),
		signed: Buffer.from(`${header}.${claims}`),
		signature: Buffer.from(signature ?? "", "base64url"),
	};
}

async function clean() {
	await db.user.deleteMany({
		where: { id: { in: [adminId, memberId, strangerId] } },
	});
	if (madeWorkspace) {
		await db.organization.deleteMany({ where: { id: WORKSPACE_ID } });
	}
}

beforeAll(async () => {
	await clean();

	const workspace = await db.organization.findUnique({
		where: { id: WORKSPACE_ID },
		select: { id: true },
	});
	if (!workspace) {
		madeWorkspace = true;
		await db.organization.create({
			data: {
				id: WORKSPACE_ID,
				name: "CRM",
				slug: `crm-${suffix}`,
				createdAt: new Date(),
			},
		});
	}

	for (const [id, role] of [
		[adminId, "owner"],
		[memberId, "member"],
		[strangerId, null],
	] as const) {
		await db.user.create({
			data: {
				id,
				name: `Rep ${id}`,
				email: `${id}@example.test`,
				emailVerified: true,
			},
		});
		if (role) {
			await db.member.create({
				data: {
					id: `mem-${id}`,
					organizationId: WORKSPACE_ID,
					userId: id,
					role,
					createdAt: new Date(),
				},
			});
		}
	}
});

afterAll(clean);

describe("opening Signals", () => {
	it("signs a short token Signals can verify with the published public key", async () => {
		const tokens = service({
			SIGNALS_URL: url,
			SIGNALS_ISSUER: issuer,
			SIGNALS_PRIVATE_KEY: Buffer.from(pem("ed25519")).toString("base64"),
		});
		const status = tokens.status();
		const now = new Date("2027-01-12T08:30:00.000Z");

		const issued = await tokens.issue(
			{ id: adminId, email: "admin@example.test", name: "Ada Admin" },
			now,
		);

		expect(status).toMatchObject({
			issuesTokens: true,
			receivesEvents: false,
			url,
			issuer,
			algorithm: "EdDSA",
		});
		expect(issued.configured).toBe(true);
		expect(issued.url).toBe(url);

		const { header, claims, signed, signature } = decode(issued.token ?? "");
		const iat = Math.floor(now.getTime() / 1000);

		expect(header).toEqual({ alg: "EdDSA", typ: "JWT" });
		expect(claims).toEqual({
			iss: issuer,
			aud: "closer-signals",
			sub: adminId,
			role: "admin",
			iat,
			exp: iat + SIGNALS.token.ttlSeconds,
			email: "admin@example.test",
			name: "Ada Admin",
		});
		expect(issued.expiresAt).toBe(new Date(claims.exp * 1000).toISOString());
		expect(
			verify(null, signed, createPublicKey(status.publicKey ?? ""), signature),
		).toBe(true);
	});

	it("signs with ES256 and RS256 keys too", async () => {
		for (const [type, algorithm] of [
			["ec", "ES256"],
			["rsa", "RS256"],
		] as const) {
			const tokens = service({
				SIGNALS_URL: url,
				SIGNALS_PRIVATE_KEY: pem(type).replaceAll("\n", "\\n"),
			});
			const issued = await tokens.issue({ id: memberId });
			const { header, claims, signed, signature } = decode(issued.token ?? "");
			const publicKey = createPublicKey(tokens.status().publicKey ?? "");

			expect(header.alg).toBe(algorithm);
			expect(claims.role).toBe("member");
			expect(claims.email).toBeUndefined();
			expect(
				verify(
					"sha256",
					signed,
					type === "ec"
						? { key: publicKey, dsaEncoding: "ieee-p1363" }
						: publicKey,
					signature,
				),
			).toBe(true);
		}
	});

	it("refuses somebody who is not a member of the workspace", async () => {
		const tokens = service({
			SIGNALS_URL: url,
			SIGNALS_PRIVATE_KEY: pem("ed25519"),
		});

		await expect(tokens.issue({ id: strangerId })).rejects.toThrow(
			"You are not a member of this workspace.",
		);
	});
});

describe("with Signals not configured", () => {
	const none = {
		configured: false,
		token: null,
		url: null,
		expiresAt: null,
	};

	it("issues nothing and does not throw when nothing is set", async () => {
		const tokens = service({});

		expect(tokens.status()).toEqual({
			receivesEvents: false,
			issuesTokens: false,
			url: null,
			issuer: null,
			algorithm: null,
			publicKey: null,
		});
		expect(await tokens.issue({ id: adminId })).toEqual(none);
		expect(await tokens.issue({ id: strangerId })).toEqual(none);
	});

	it("issues nothing with a key and no address, or an address and no key", async () => {
		const keyOnly = service({ SIGNALS_PRIVATE_KEY: pem("ed25519") });
		const urlOnly = service({ SIGNALS_URL: url });

		expect(keyOnly.status().issuesTokens).toBe(false);
		expect(await keyOnly.issue({ id: adminId })).toEqual(none);
		expect(urlOnly.status().issuesTokens).toBe(false);
		expect(await urlOnly.issue({ id: adminId })).toEqual(none);
	});

	it("treats an unreadable or unsupported key as not configured", async () => {
		const garbage = service({
			SIGNALS_URL: url,
			SIGNALS_PRIVATE_KEY: "not a key",
		});
		const curve = service({
			SIGNALS_URL: url,
			SIGNALS_PRIVATE_KEY: generateKeyPairSync("ec", {
				namedCurve: "secp384r1",
			})
				.privateKey.export({ type: "pkcs8", format: "pem" })
				.toString(),
		});

		expect(garbage.status().issuesTokens).toBe(false);
		expect(await garbage.issue({ id: adminId })).toEqual(none);
		expect(curve.status().issuesTokens).toBe(false);
		expect(await curve.issue({ id: adminId })).toEqual(none);
	});

	it("reports that it receives events once the secret is set", () => {
		expect(
			service({ SIGNALS_WEBHOOK_SECRET: "x".repeat(32) }).status()
				.receivesEvents,
		).toBe(true);
	});
});
