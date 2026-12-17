import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { db, RecordSource, SignalLinkKind, SourceChannel } from "@crm/db";
import type { AgentTriggerService } from "../src/agent/agent-trigger.service";
import { CompaniesService } from "../src/companies/companies.service";
import { ActivityStampService } from "../src/crm/activity-stamp.service";
import { ConversionService } from "../src/currency/conversion.service";
import { DealsService } from "../src/deals/deals.service";
import { FieldsService } from "../src/fields/fields.service";
import {
	attachSignalRequest,
	dealsUpdatedSinceOutput,
	type LeadQualifiedEvent,
	leadQualifiedEvent,
	leadQualifiedResponse,
} from "../src/signals/signals.contracts";
import { SignalsDealsService } from "../src/signals/signals-deals.service";
import { SignalsInboundService } from "../src/signals/signals-inbound.service";
import { withDiscardedCrmEvents } from "./agent-trigger.stub";
import attachFixture from "./fixtures/signals/attach-to-deal.request.json";
import dealsFixture from "./fixtures/signals/deals-updated-since.response.json";
import leadFixture from "./fixtures/signals/lead-qualified.request.json";
import leadResponseFixture from "./fixtures/signals/lead-qualified.response.json";

const suffix = process.env.TEST_RUN_ID ?? "signals-attribution-spec";
const userId = `user-${suffix}`;
const prefix = `sig-${suffix}-`;
const emailDomain = `${suffix}.example`;

const researched: string[] = [];

const agent = {
	contactCreated: async (id: string) => {
		researched.push(id);
		return true;
	},
	companyCreated: async (id: string) => {
		researched.push(id);
	},
	withCrmEvents: withDiscardedCrmEvents,
} as unknown as AgentTriggerService;

const stamp = new ActivityStampService(db);
const fields = new FieldsService(db, {
	fieldBackfill: async () => undefined,
} as never);
const deals = new DealsService(
	db,
	agent,
	stamp,
	new ConversionService(db),
	fields,
);
const inbound = new SignalsInboundService(db, agent);
const pull = new SignalsDealsService(db);

const startedAt = new Date();
const dealIds: string[] = [];

function lead(
	key: string,
	options: { company?: string | null; email?: string | null } = {},
): LeadQualifiedEvent {
	return leadQualifiedEvent.parse({
		...leadFixture,
		id: `${prefix}${key}`,
		author: `${key} ${suffix}`,
		extracted: {
			...leadFixture.extracted,
			company: options.company === undefined ? null : options.company,
			email: options.email === undefined ? null : options.email,
		},
	});
}

function companyName(key: string): string {
	return `${key} Co ${suffix}`;
}

async function manualCompany(key: string): Promise<string> {
	const company = await db.company.create({
		data: { name: companyName(key) },
		select: { id: true },
	});

	return company.id;
}

async function newDeal(companyId: string, amountCents?: number) {
	const deal = await deals.create({
		name: `Deal ${suffix}`,
		companyId,
		ownerId: userId,
		amountCents,
		currency: "USD",
	});
	dealIds.push(deal.id);

	return deal.id;
}

async function attribution(dealId: string) {
	return db.deal.findUniqueOrThrow({
		where: { id: dealId },
		select: {
			sourceSignalId: true,
			sourceChannel: true,
			signals: {
				select: { signalId: true, kind: true },
				orderBy: { signalId: "asc" },
			},
		},
	});
}

async function pulled(dealId: string) {
	const page = await pull.updatedSince({
		since: startedAt.toISOString(),
		limit: 500,
	});

	return page.deals.find((deal) => deal.id === dealId);
}

async function clean() {
	await db.deletedDealSignal.deleteMany({
		where: {
			OR: [
				{ dealId: { in: dealIds } },
				{ sourceSignalId: { startsWith: prefix } },
			],
		},
	});
	await db.deal.deleteMany({
		where: { company: { name: { endsWith: suffix } } },
	});
	await db.contact.deleteMany({
		where: {
			OR: [
				{ sourceSignalId: { startsWith: prefix } },
				{ email: { endsWith: `@${emailDomain}` } },
				{ lastName: suffix },
			],
		},
	});
	await db.company.deleteMany({ where: { name: { endsWith: suffix } } });
	await db.user.deleteMany({ where: { id: userId } });
}

beforeAll(async () => {
	await clean();
	await db.user.create({
		data: {
			id: userId,
			name: "Signals Rep",
			email: `${userId}@example.test`,
			emailVerified: true,
		},
	});
});

afterAll(clean);

describe("the shared contract fixtures", () => {
	it("parse with the schemas the routes use", () => {
		expect(leadQualifiedEvent.safeParse(leadFixture).success).toBe(true);
		expect(leadQualifiedResponse.safeParse(leadResponseFixture).success).toBe(
			true,
		);
		expect(attachSignalRequest.safeParse(attachFixture).success).toBe(true);
		expect(dealsUpdatedSinceOutput.safeParse(dealsFixture).success).toBe(true);
	});
});

describe("a qualified lead that becomes a won deal", () => {
	const event = lead("Won", { company: companyName("Won") });
	let contactId: string;
	let companyId: string;
	let dealId: string;

	it("creates the contact and the company with the signal as their source", async () => {
		const answer = await inbound.leadQualified(event);

		expect(leadQualifiedResponse.safeParse(answer).success).toBe(true);
		expect(answer.company_id).not.toBeNull();

		contactId = answer.contact_id;
		companyId = answer.company_id as string;

		const contact = await db.contact.findUniqueOrThrow({
			where: { id: contactId },
		});
		const company = await db.company.findUniqueOrThrow({
			where: { id: companyId },
		});

		expect(contact.firstName).toBe("Won");
		expect(contact.companyId).toBe(companyId);
		expect(contact.source).toBe(RecordSource.SIGNAL);
		expect(contact.sourceSignalId).toBe(event.id);
		expect(contact.sourceChannel).toBe(SourceChannel.CLOSER_SIGNALS);
		expect(company.source).toBe(RecordSource.SIGNAL);
		expect(company.sourceSignalId).toBe(event.id);
		expect(company.sourceChannel).toBe(SourceChannel.CLOSER_SIGNALS);
		expect(researched).toContain(contactId);
		expect(researched).toContain(companyId);
	});

	it("answers a repeat of the same signal with the same records and creates nothing", async () => {
		const answer = await inbound.leadQualified(event);

		expect(answer).toEqual({ contact_id: contactId, company_id: companyId });
		expect(
			await db.contact.count({ where: { sourceSignalId: event.id } }),
		).toBe(1);
		expect(
			await db.company.count({ where: { sourceSignalId: event.id } }),
		).toBe(1);
	});

	it("gives a deal created from that contact the signal as its source", async () => {
		dealId = await newDeal(companyId, 1_200_000);
		await deals.attachContact({ dealId, contactId });

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBe(event.id);
		expect(deal.sourceChannel).toBe(SourceChannel.CLOSER_SIGNALS);
		expect(deal.signals).toEqual([
			{ signalId: event.id, kind: SignalLinkKind.SOURCED },
		]);
	});

	it("keeps the source when the deal is won, and the pull returns it with the amount", async () => {
		await deals.setStage({ id: dealId, stage: "CLOSED_WON" }, userId);

		const deal = await attribution(dealId);
		const row = await pulled(dealId);

		expect(deal.sourceSignalId).toBe(event.id);
		expect(row).toMatchObject({
			id: dealId,
			stage: "CLOSED_WON",
			status: "won",
			amount: 12000,
			currency: "USD",
			deleted: false,
			source_signal_id: event.id,
			signal_ids: [event.id],
		});
		expect(row?.closed_at).not.toBeNull();
	});

	it("keeps the source through an edit and a reopen", async () => {
		await deals.update(dealId, { name: `Renamed ${suffix}`, amountCents: 500 });
		await deals.setStage({ id: dealId, stage: "CONTRACT_SENT" }, userId);

		const deal = await attribution(dealId);
		const row = await pulled(dealId);

		expect(deal.sourceSignalId).toBe(event.id);
		expect(row).toMatchObject({ status: "open", amount: 5, closed_at: null });
	});
});

describe("the deal rule", () => {
	it("copies the source from the first linked contact that has one", async () => {
		const event = lead("Solo");
		const answer = await inbound.leadQualified(event);
		const companyId = await manualCompany("Solo");

		expect(answer.company_id).toBeNull();

		await db.contact.update({
			where: { id: answer.contact_id },
			data: { companyId },
		});
		const plain = await db.contact.create({
			data: { firstName: "Plain", lastName: suffix, companyId },
			select: { id: true },
		});

		const dealId = await newDeal(companyId);
		expect((await attribution(dealId)).sourceSignalId).toBeNull();

		await deals.attachContact({ dealId, contactId: plain.id });
		expect((await attribution(dealId)).sourceSignalId).toBeNull();

		await deals.attachContact({ dealId, contactId: answer.contact_id });
		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBe(event.id);
		expect(deal.sourceChannel).toBe(SourceChannel.CLOSER_SIGNALS);
		expect(deal.signals).toEqual([
			{ signalId: event.id, kind: SignalLinkKind.SOURCED },
		]);
	});

	it("never overwrites a source that is already set", async () => {
		const first = lead("First", { company: companyName("Twice") });
		const firstAnswer = await inbound.leadQualified(first);
		const companyId = firstAnswer.company_id as string;

		const second = lead("Second");
		const secondAnswer = await inbound.leadQualified(second);
		await db.contact.update({
			where: { id: secondAnswer.contact_id },
			data: { companyId },
		});

		const dealId = await newDeal(companyId);
		await deals.attachContact({ dealId, contactId: secondAnswer.contact_id });
		await deals.attachContact({ dealId, contactId: firstAnswer.contact_id });
		await deals.attachContact({ dealId, contactId: secondAnswer.contact_id });

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBe(first.id);
		expect(deal.signals).toEqual([
			{ signalId: first.id, kind: SignalLinkKind.SOURCED },
			{ signalId: second.id, kind: SignalLinkKind.INFLUENCED },
		]);
	});

	it("counts a signal that arrives after the deal as influenced, not as the source", async () => {
		const companyId = await manualCompany("Late");
		const dealId = await newDeal(companyId);

		const event = lead("Late");
		const answer = await inbound.leadQualified(event);
		await db.contact.update({
			where: { id: answer.contact_id },
			data: { companyId },
		});
		await deals.attachContact({ dealId, contactId: answer.contact_id });

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBeNull();
		expect(deal.signals).toEqual([
			{ signalId: event.id, kind: SignalLinkKind.INFLUENCED },
		]);
	});

	it("leaves a deal with no signal exactly as before", async () => {
		const companyId = await manualCompany("Untouched");
		const contact = await db.contact.create({
			data: { firstName: "Nobody", lastName: suffix, companyId },
			select: { id: true },
		});
		const dealId = await newDeal(companyId, 4_200);
		await deals.attachContact({ dealId, contactId: contact.id });

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBeNull();
		expect(deal.sourceChannel).toBeNull();
		expect(deal.signals).toEqual([]);
		expect(await pulled(dealId)).toBeUndefined();
	});
});

describe("a signal about somebody already in the CRM", () => {
	const email = `known@${emailDomain}`;
	let contactId: string;
	let companyId: string;
	let openDealId: string;
	let wonDealId: string;

	beforeAll(async () => {
		companyId = await manualCompany("Known");
		const contact = await db.contact.create({
			data: { firstName: "Known", lastName: suffix, email, companyId },
			select: { id: true },
		});
		contactId = contact.id;

		openDealId = await newDeal(companyId);
		wonDealId = await newDeal(companyId);
		await deals.attachContact({ dealId: openDealId, contactId });
		await deals.attachContact({ dealId: wonDealId, contactId });
		await deals.setStage({ id: wonDealId, stage: "CLOSED_WON" }, userId);
	});

	it("links the contact, keeps its source and records the signal as influenced", async () => {
		const event = lead("Known", {
			email: email.toUpperCase(),
			company: companyName("Never Created"),
		});
		const answer = await inbound.leadQualified(event);

		expect(answer).toEqual({ contact_id: contactId, company_id: companyId });

		const contact = await db.contact.findUniqueOrThrow({
			where: { id: contactId },
			select: {
				source: true,
				sourceSignalId: true,
				sourceChannel: true,
				signals: { select: { signalId: true, kind: true } },
			},
		});

		expect(contact.source).toBe(RecordSource.MANUAL);
		expect(contact.sourceSignalId).toBeNull();
		expect(contact.sourceChannel).toBeNull();
		expect(contact.signals).toEqual([
			{ signalId: event.id, kind: SignalLinkKind.INFLUENCED },
		]);
		expect(
			await db.company.count({
				where: { name: companyName("Never Created") },
			}),
		).toBe(0);

		const open = await attribution(openDealId);
		const won = await attribution(wonDealId);

		expect(open.sourceSignalId).toBeNull();
		expect(open.signals).toEqual([
			{ signalId: event.id, kind: SignalLinkKind.INFLUENCED },
		]);
		expect(won.signals).toEqual([]);
		expect(await pulled(openDealId)).toMatchObject({
			source_signal_id: null,
			signal_ids: [event.id],
		});

		const again = await inbound.leadQualified(event);
		expect(again).toEqual(answer);
	});

	it("carries the influence to a later deal with that contact, without a source", async () => {
		const dealId = await newDeal(companyId);
		await deals.attachContact({ dealId, contactId });

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBeNull();
		expect(deal.signals).toEqual([
			{ signalId: `${prefix}Known`, kind: SignalLinkKind.INFLUENCED },
		]);
	});

	it("links a named company that exists and keeps that company's source", async () => {
		const event = lead("Colleague", { company: companyName("known") });
		const answer = await inbound.leadQualified(event);

		expect(answer.company_id).toBe(companyId);

		const company = await db.company.findUniqueOrThrow({
			where: { id: companyId },
			select: { source: true, sourceSignalId: true },
		});

		expect(company.source).toBe(RecordSource.MANUAL);
		expect(company.sourceSignalId).toBeNull();
	});
});

describe("attach to deal", () => {
	it("links once per deal and signal, and never demotes the source", async () => {
		const event = lead("Attach", { company: companyName("Attach") });
		const answer = await inbound.leadQualified(event);
		const dealId = await newDeal(answer.company_id as string);
		const extra = `${prefix}extra`;

		const first = await inbound.attachToDeal(dealId, {
			signal_id: extra,
			kind: "influenced",
		});
		const second = await inbound.attachToDeal(dealId, {
			signal_id: extra,
			kind: "influenced",
		});
		const source = await inbound.attachToDeal(dealId, {
			signal_id: event.id,
			kind: "influenced",
		});

		expect(first).toEqual({
			deal_id: dealId,
			signal_id: extra,
			kind: "influenced",
		});
		expect(second).toEqual(first);
		expect(source.kind).toBe("sourced");

		const deal = await attribution(dealId);

		expect(deal.sourceSignalId).toBe(event.id);
		expect(deal.signals).toEqual(
			[
				{ signalId: event.id, kind: SignalLinkKind.SOURCED },
				{ signalId: extra, kind: SignalLinkKind.INFLUENCED },
			].sort((a, b) => a.signalId.localeCompare(b.signalId)),
		);
		expect((await pulled(dealId))?.signal_ids.sort()).toEqual(
			[event.id, extra].sort(),
		);
	});

	it("refuses a deal that does not exist", async () => {
		await expect(
			inbound.attachToDeal("no-such-deal", {
				signal_id: `${prefix}x`,
				kind: "influenced",
			}),
		).rejects.toThrow("No deal with id no-such-deal.");
	});
});

describe("deals updated since", () => {
	it("marks an archived deal deleted and a restored one live again", async () => {
		const event = lead("Archive", { company: companyName("Archive") });
		const answer = await inbound.leadQualified(event);
		const dealId = await newDeal(answer.company_id as string);

		await deals.archive(dealId);
		expect(await pulled(dealId)).toMatchObject({ deleted: true });

		await deals.restore(dealId);
		expect(await pulled(dealId)).toMatchObject({ deleted: false });
	});

	it("still reports a purged deal, so its outcome can be removed", async () => {
		const event = lead("Purge", { company: companyName("Purge") });
		const answer = await inbound.leadQualified(event);
		const dealId = await newDeal(answer.company_id as string);

		await deals.purge(dealId);

		expect(await pulled(dealId)).toEqual({
			id: dealId,
			stage: null,
			status: null,
			amount: null,
			currency: null,
			closed_at: null,
			updated_at: expect.any(String),
			deleted: true,
			source_signal_id: event.id,
			signal_ids: [event.id],
		});
	});

	it("reports the deals a purged company takes with it", async () => {
		const event = lead("Cascade", { company: companyName("Cascade") });
		const answer = await inbound.leadQualified(event);
		const companyId = answer.company_id as string;
		const dealId = await newDeal(companyId);

		const companies = new CompaniesService(
			db,
			agent,
			{} as never,
			{} as never,
			stamp,
			new ConversionService(db),
			fields,
		);
		await companies.purge(companyId);

		expect(await pulled(dealId)).toMatchObject({
			deleted: true,
			source_signal_id: event.id,
		});
	});

	it("pages through every row once, oldest change first", async () => {
		const seen: string[] = [];
		let cursor: string | undefined;

		do {
			const page = await pull.updatedSince({
				since: startedAt.toISOString(),
				limit: 2,
				cursor,
			});
			seen.push(...page.deals.map((deal) => deal.id));
			cursor = page.next_cursor ?? undefined;
		} while (cursor);

		const all = await pull.updatedSince({
			since: startedAt.toISOString(),
			limit: 500,
		});

		expect(seen).toEqual(all.deals.map((deal) => deal.id));
		expect(new Set(seen).size).toBe(seen.length);
		expect(seen.length).toBeGreaterThan(2);
	});

	it("returns nothing changed before the given time", async () => {
		const page = await pull.updatedSince({
			since: new Date(Date.now() + 60_000).toISOString(),
			limit: 500,
		});

		expect(page).toEqual({ deals: [], next_cursor: null });
	});

	it("refuses a cursor it did not issue", async () => {
		await expect(
			pull.updatedSince({
				since: startedAt.toISOString(),
				limit: 10,
				cursor: "not-a-cursor",
			}),
		).rejects.toThrow("That cursor is not one this API issued.");
	});
});
