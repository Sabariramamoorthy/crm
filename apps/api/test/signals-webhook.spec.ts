import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db } from "@crm/db";
import type { INestApplication } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import {
	SignalsController,
	SignedRequestReader,
} from "../src/signals/signals.controller";
import { SignalsInboundService } from "../src/signals/signals-inbound.service";
import { isValidSignature, signBody } from "../src/signals/signature";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";
import attachFixture from "./fixtures/signals/attach-to-deal.request.json";
import leadFixture from "./fixtures/signals/lead-qualified.request.json";

const suffix = process.env.TEST_RUN_ID ?? "signals-webhook-spec";
const secret = "test-signals-secret-at-least-32-characters";
const signalId = `sig-${suffix}-lead`;
const company = `Webhook Co ${suffix}`;

const agent = {
	contactCreated: async () => true,
	companyCreated: async () => undefined,
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;

const body = JSON.stringify({
	...leadFixture,
	id: signalId,
	extracted: { ...leadFixture.extracted, company, email: null },
});

async function appWith(env: Record<string, string>): Promise<INestApplication> {
	const moduleRef = await Test.createTestingModule({
		controllers: [SignalsController],
		providers: [
			SignedRequestReader,
			{
				provide: ConfigService,
				useValue: { get: (key: string) => env[key] },
			},
			{
				provide: SignalsInboundService,
				useValue: new SignalsInboundService(db, agent),
			},
		],
	}).compile();

	const app = moduleRef.createNestApplication({ bodyParser: false });
	await app.init();

	return app;
}

function post(app: INestApplication, path: string, _raw: string) {
	return request(app.getHttpServer())
		.post(path)
		.set("content-type", "application/json");
}

async function clean() {
	await db.contact.deleteMany({
		where: { sourceSignalId: { startsWith: `sig-${suffix}-` } },
	});
	await db.company.deleteMany({ where: { name: company } });
}

describe("the signature", () => {
	const payload = Buffer.from('{"a":1}');

	it("accepts the hex HMAC-SHA256 of the body, with or without a prefix", () => {
		const signature = signBody(secret, payload);

		expect(isValidSignature(secret, payload, signature)).toBe(true);
		expect(isValidSignature(secret, payload, `sha256=${signature}`)).toBe(true);
		expect(isValidSignature(secret, payload, signature.toUpperCase())).toBe(
			true,
		);
	});

	it("refuses a missing, malformed or wrong signature", () => {
		const signature = signBody(secret, payload);

		expect(isValidSignature(secret, payload, undefined)).toBe(false);
		expect(isValidSignature(secret, payload, "")).toBe(false);
		expect(isValidSignature(secret, payload, "not-hex")).toBe(false);
		expect(isValidSignature(secret, payload, signature.slice(2))).toBe(false);
		expect(isValidSignature("another-secret", payload, signature)).toBe(false);
		expect(isValidSignature(secret, Buffer.from('{"a":2}'), signature)).toBe(
			false,
		);
	});
});

describe("POST /api/signals/events", () => {
	let app: INestApplication;

	beforeAll(async () => {
		await clean();
		app = await appWith({ SIGNALS_WEBHOOK_SECRET: secret });
	});

	afterAll(async () => {
		await app.close();
		await clean();
	});

	it("refuses a body with no signature and creates nothing", async () => {
		const response = await post(app, "/api/signals/events", body).send(body);

		expect(response.status).toBe(401);
		expect(
			await db.contact.count({ where: { sourceSignalId: signalId } }),
		).toBe(0);
	});

	it("refuses a signature made with another secret", async () => {
		const response = await post(app, "/api/signals/events", body)
			.set("x-signature", signBody("another-secret-of-the-same-length!!", body))
			.send(body);

		expect(response.status).toBe(401);
	});

	it("refuses a body changed after it was signed", async () => {
		const response = await post(app, "/api/signals/events", body)
			.set("x-signature", signBody(secret, body))
			.send(body.replace("Priya", "Mallory"));

		expect(response.status).toBe(401);
		expect(
			await db.contact.count({ where: { sourceSignalId: signalId } }),
		).toBe(0);
	});

	it("files a signed lead and answers with the contact and company", async () => {
		const response = await post(app, "/api/signals/events", body)
			.set("x-signature", signBody(secret, body))
			.send(body);

		expect(response.status).toBe(200);
		expect(Object.keys(response.body).sort()).toEqual([
			"company_id",
			"contact_id",
		]);

		const contact = await db.contact.findUniqueOrThrow({
			where: { id: response.body.contact_id },
			select: { sourceSignalId: true, companyId: true },
		});

		expect(contact.sourceSignalId).toBe(signalId);
		expect(contact.companyId).toBe(response.body.company_id);
	});

	it("answers the same signal again with the same ids and no second contact", async () => {
		const send = () =>
			post(app, "/api/signals/events", body)
				.set("x-signature", `sha256=${signBody(secret, body)}`)
				.send(body);

		const [first, second] = await Promise.all([send(), send()]);

		expect(first.status).toBe(200);
		expect(second.body).toEqual(first.body);
		expect(
			await db.contact.count({ where: { sourceSignalId: signalId } }),
		).toBe(1);
		expect(await db.company.count({ where: { name: company } })).toBe(1);
	});

	it("acknowledges an event it does not handle and changes nothing", async () => {
		const other = JSON.stringify({ event: "lead.updated", id: signalId });
		const response = await post(app, "/api/signals/events", other)
			.set("x-signature", signBody(secret, other))
			.send(other);

		expect(response.status).toBe(200);
		expect(response.body).toEqual({ ignored: true, event: "lead.updated" });
	});

	it("refuses a signed lead that is missing its id", async () => {
		const broken = JSON.stringify({ event: "lead.qualified", author: "A B" });
		const response = await post(app, "/api/signals/events", broken)
			.set("x-signature", signBody(secret, broken))
			.send(broken);

		expect(response.status).toBe(400);
	});

	it("refuses a signed body that is not JSON", async () => {
		const response = await post(app, "/api/signals/events", "nope")
			.set("x-signature", signBody(secret, "nope"))
			.send("nope");

		expect(response.status).toBe(400);
	});
});

describe("POST /api/deals/{deal_id}/signals", () => {
	let app: INestApplication;
	const attach = JSON.stringify(attachFixture);

	beforeAll(async () => {
		app = await appWith({ SIGNALS_WEBHOOK_SECRET: secret });
	});

	afterAll(async () => {
		await app.close();
	});

	it("refuses an unsigned request", async () => {
		const response = await post(app, "/api/deals/any/signals", attach).send(
			attach,
		);

		expect(response.status).toBe(401);
	});

	it("answers 404 for a deal that does not exist", async () => {
		const response = await post(app, "/api/deals/no-such-deal/signals", attach)
			.set("x-signature", signBody(secret, attach))
			.send(attach);

		expect(response.status).toBe(404);
	});

	it("refuses a kind other than influenced", async () => {
		const sourced = JSON.stringify({ ...attachFixture, kind: "sourced" });
		const response = await post(app, "/api/deals/any/signals", sourced)
			.set("x-signature", signBody(secret, sourced))
			.send(sourced);

		expect(response.status).toBe(400);
	});
});

describe("with no Signals configuration", () => {
	let app: INestApplication;

	beforeAll(async () => {
		app = await appWith({});
	});

	afterAll(async () => {
		await app.close();
	});

	it("answers 503 on both routes, even to a correctly signed body", async () => {
		const event = await post(app, "/api/signals/events", body)
			.set("x-signature", signBody(secret, body))
			.send(body);
		const attach = await post(app, "/api/deals/any/signals", body)
			.set("x-signature", signBody(secret, body))
			.send(body);

		expect(event.status).toBe(503);
		expect(attach.status).toBe(503);
	});
});
