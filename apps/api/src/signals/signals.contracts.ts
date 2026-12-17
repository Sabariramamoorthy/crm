import { z } from "zod";
import { SIGNALS } from "./signals-config";

const signalId = z.string().trim().min(1).max(200);

export const LEAD_QUALIFIED = "lead.qualified";

export const signalEventEnvelope = z.looseObject({
	event: z.string().trim().min(1),
});

export const leadQualifiedEvent = z.looseObject({
	event: z.literal(LEAD_QUALIFIED),
	id: signalId,
	author: z.string().trim().min(1).max(200),
	extracted: z
		.looseObject({
			company: z.string().trim().max(200).nullish(),
			email: z.string().trim().max(320).nullish(),
		})
		.nullish(),
});

export type LeadQualifiedEvent = z.infer<typeof leadQualifiedEvent>;

export const leadQualifiedResponse = z.object({
	contact_id: z.string(),
	company_id: z.string().nullable(),
});

export type LeadQualifiedResponse = z.infer<typeof leadQualifiedResponse>;

export const attachSignalRequest = z.object({
	signal_id: signalId,
	kind: z.literal("influenced"),
});

export type AttachSignalRequest = z.infer<typeof attachSignalRequest>;

const signalLinkKind = z.enum(["sourced", "influenced"]);

export const attachSignalResponse = z.object({
	deal_id: z.string(),
	signal_id: z.string(),
	kind: signalLinkKind,
});

export type AttachSignalResponse = z.infer<typeof attachSignalResponse>;

export const dealsUpdatedSinceInput = z.object({
	since: z.iso.datetime({ offset: true }),
	cursor: z.string().trim().min(1).max(200).optional(),
	limit: z.coerce
		.number()
		.int()
		.min(1)
		.max(SIGNALS.deals.maxLimit)
		.default(SIGNALS.deals.defaultLimit),
});

export type DealsUpdatedSinceInput = z.infer<typeof dealsUpdatedSinceInput>;

export const signalDealOutput = z.object({
	id: z.string(),
	stage: z.string().nullable(),
	status: z.enum(["open", "won", "lost"]).nullable(),
	amount: z.number().nullable(),
	currency: z.string().nullable(),
	closed_at: z.string().nullable(),
	updated_at: z.string(),
	deleted: z.boolean(),
	source_signal_id: z.string().nullable(),
	signal_ids: z.array(z.string()),
});

export type SignalDeal = z.infer<typeof signalDealOutput>;

export const dealsUpdatedSinceOutput = z.object({
	deals: z.array(signalDealOutput),
	next_cursor: z.string().nullable(),
});

export type DealsUpdatedSince = z.infer<typeof dealsUpdatedSinceOutput>;

export const signalsStatusOutput = z.object({
	receivesEvents: z.boolean(),
	issuesTokens: z.boolean(),
	url: z.string().nullable(),
	issuer: z.string().nullable(),
	algorithm: z.enum(["EdDSA", "ES256", "RS256"]).nullable(),
	publicKey: z.string().nullable(),
});

export type SignalsStatus = z.infer<typeof signalsStatusOutput>;

export const signalsTokenOutput = z.object({
	configured: z.boolean(),
	token: z.string().nullable(),
	url: z.string().nullable(),
	expiresAt: z.string().nullable(),
});

export type SignalsToken = z.infer<typeof signalsTokenOutput>;
