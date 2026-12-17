import {
	type Db,
	type Prisma,
	RecordSource,
	SignalLinkKind,
	SourceChannel,
} from "@crm/db";
import { OPEN_DEAL_STAGES } from "@crm/db/deal-stage";
import { lockIdempotencyKey } from "@crm/db/idempotency";
import { Injectable, Logger, NotFoundException } from "@nestjs/common";
import { AgentTriggerService } from "../agent/agent-trigger.service";
import { normalizeEmail } from "../crm/values";
import { InjectDatabase } from "../database/database.constants";
import { splitName } from "../mailbox/participants";
import { linkInfluencedSignal } from "./signal-attribution";
import type {
	AttachSignalRequest,
	AttachSignalResponse,
	LeadQualifiedEvent,
	LeadQualifiedResponse,
} from "./signals.contracts";

type Tx = Prisma.TransactionClient;

type LeadOutcome = {
	contactId: string;
	companyId: string | null;
	createdContact: boolean;
	createdCompany: boolean;
	replayed: boolean;
};

const REASON = "Sent from Closer Signals";

@Injectable()
export class SignalsInboundService {
	private readonly logger = new Logger(SignalsInboundService.name);

	constructor(
		@InjectDatabase() private readonly db: Db,
		private readonly agent: AgentTriggerService,
	) {}

	async leadQualified(
		event: LeadQualifiedEvent,
	): Promise<LeadQualifiedResponse> {
		const outcome = await this.agent.withCrmEvents(async (tx, emit) => {
			await lockIdempotencyKey(tx, `signal:${event.id}`);

			const seen = await tx.contactSignal.findUnique({
				where: { signalId: event.id },
				select: { contactId: true, companyId: true },
			});

			if (seen) {
				return {
					contactId: seen.contactId,
					companyId: seen.companyId,
					createdContact: false,
					createdCompany: false,
					replayed: true,
				} satisfies LeadOutcome;
			}

			const email = normalizeEmail(event.extracted?.email ?? "");
			const existing = email ? await this.contactByEmail(tx, email) : null;

			if (existing) {
				await this.recordInfluence(tx, event.id, existing);

				return {
					contactId: existing.id,
					companyId: existing.companyId,
					createdContact: false,
					createdCompany: false,
					replayed: false,
				} satisfies LeadOutcome;
			}

			const company = await this.companyNamed(
				tx,
				event.extracted?.company ?? null,
				event.id,
			);
			const { firstName, lastName } = splitName(event.author, email ?? "");

			const contact = await tx.contact.create({
				data: {
					firstName,
					lastName,
					email,
					companyId: company?.id ?? null,
					source: RecordSource.SIGNAL,
					sourceSignalId: event.id,
					sourceChannel: SourceChannel.CLOSER_SIGNALS,
				},
				select: {
					id: true,
					firstName: true,
					lastName: true,
					email: true,
					companyId: true,
					createdAt: true,
				},
			});

			await tx.contactSignal.create({
				data: {
					signalId: event.id,
					contactId: contact.id,
					companyId: contact.companyId,
					kind: SignalLinkKind.SOURCED,
				},
			});

			if (company?.created) {
				await emit({
					type: "company.created",
					record: { kind: "company", id: company.id },
					occurredAt: contact.createdAt,
					data: { name: company.name, domain: null },
				});
			}

			await emit({
				type: "contact.created",
				record: { kind: "contact", id: contact.id },
				occurredAt: contact.createdAt,
				data: {
					firstName: contact.firstName,
					lastName: contact.lastName,
					email: contact.email,
					companyId: contact.companyId,
				},
			});

			return {
				contactId: contact.id,
				companyId: contact.companyId,
				createdContact: true,
				createdCompany: company?.created ?? false,
				replayed: false,
			} satisfies LeadOutcome;
		});

		await this.queueResearch(outcome);

		this.logger.log({
			message: "Signal received",
			signalId: event.id,
			contactId: outcome.contactId,
			companyId: outcome.companyId,
			createdContact: outcome.createdContact,
			createdCompany: outcome.createdCompany,
			replayed: outcome.replayed,
		});

		return { contact_id: outcome.contactId, company_id: outcome.companyId };
	}

	async attachToDeal(
		dealId: string,
		input: AttachSignalRequest,
	): Promise<AttachSignalResponse> {
		const kind = await this.db.$transaction(async (tx) => {
			await lockIdempotencyKey(tx, `deal-signals:${dealId}`);

			const deal = await tx.deal.findUnique({
				where: { id: dealId },
				select: { id: true },
			});

			if (!deal) {
				throw new NotFoundException(`No deal with id ${dealId}.`);
			}

			await linkInfluencedSignal(tx, [dealId], input.signal_id);

			const link = await tx.dealSignal.findUniqueOrThrow({
				where: {
					dealId_signalId: { dealId, signalId: input.signal_id },
				},
				select: { kind: true },
			});

			return link.kind;
		});

		this.logger.log({
			message: "Signal attached to deal",
			dealId,
			signalId: input.signal_id,
			kind,
		});

		return {
			deal_id: dealId,
			signal_id: input.signal_id,
			kind: kind === SignalLinkKind.SOURCED ? "sourced" : "influenced",
		};
	}

	private contactByEmail(tx: Tx, email: string) {
		return tx.contact.findFirst({
			where: {
				email: { equals: email, mode: "insensitive" },
				archivedAt: null,
			},
			select: { id: true, companyId: true },
		});
	}

	private async recordInfluence(
		tx: Tx,
		signalId: string,
		contact: { id: string; companyId: string | null },
	): Promise<void> {
		await tx.contactSignal.create({
			data: {
				signalId,
				contactId: contact.id,
				companyId: contact.companyId,
				kind: SignalLinkKind.INFLUENCED,
			},
		});

		const open = await tx.dealContact.findMany({
			where: {
				contactId: contact.id,
				deal: { stage: { in: [...OPEN_DEAL_STAGES] }, archivedAt: null },
			},
			select: { dealId: true },
		});

		await linkInfluencedSignal(
			tx,
			open.map((row) => row.dealId),
			signalId,
		);
	}

	private async companyNamed(
		tx: Tx,
		named: string | null,
		signalId: string,
	): Promise<{ id: string; name: string; created: boolean } | null> {
		const name = named?.trim().replace(/\s+/g, " ");
		if (!name) return null;

		await lockIdempotencyKey(tx, `signal-company:${name.toLowerCase()}`);

		const existing = await tx.company.findFirst({
			where: { name: { equals: name, mode: "insensitive" }, archivedAt: null },
			orderBy: { createdAt: "asc" },
			select: { id: true, name: true },
		});

		if (existing) return { ...existing, created: false };

		const company = await tx.company.create({
			data: {
				name,
				source: RecordSource.SIGNAL,
				sourceSignalId: signalId,
				sourceChannel: SourceChannel.CLOSER_SIGNALS,
			},
			select: { id: true, name: true },
		});

		return { ...company, created: true };
	}

	private async queueResearch(outcome: LeadOutcome): Promise<void> {
		try {
			if (outcome.createdCompany && outcome.companyId) {
				await this.agent.companyCreated(outcome.companyId, REASON);
			}
			if (outcome.createdContact) {
				await this.agent.contactCreated(outcome.contactId, REASON);
			}
		} catch (error) {
			this.logger.error(
				{ message: "Signal research was not queued" },
				error instanceof Error ? error.stack : String(error),
			);
		}
	}
}
