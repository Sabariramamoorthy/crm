import { type Prisma, SignalLinkKind, SourceChannel } from "@crm/db";
import { lockIdempotencyKey } from "@crm/db/idempotency";

type Tx = Prisma.TransactionClient;

export type SignalSource = {
	sourceSignalId: string;
	sourceChannel: SourceChannel;
};

export async function companySignalSource(
	tx: Tx,
	companyId: string,
): Promise<SignalSource | null> {
	const company = await tx.company.findUnique({
		where: { id: companyId },
		select: { sourceSignalId: true, sourceChannel: true },
	});

	if (!company?.sourceSignalId) return null;

	return {
		sourceSignalId: company.sourceSignalId,
		sourceChannel: company.sourceChannel ?? SourceChannel.CLOSER_SIGNALS,
	};
}

export async function recordSourcedDeal(
	tx: Tx,
	dealId: string,
	signalId: string,
): Promise<void> {
	await tx.dealSignal.createMany({
		data: [{ dealId, signalId, kind: SignalLinkKind.SOURCED }],
		skipDuplicates: true,
	});
}

export async function carryContactSignalsToDeal(
	tx: Tx,
	dealId: string,
	contactId: string,
): Promise<void> {
	const contact = await tx.contact.findUnique({
		where: { id: contactId },
		select: {
			sourceSignalId: true,
			sourceChannel: true,
			createdAt: true,
			signals: { select: { signalId: true, createdAt: true } },
		},
	});

	if (!contact) return;

	const signalIds = new Set(contact.signals.map((signal) => signal.signalId));
	if (contact.sourceSignalId) signalIds.add(contact.sourceSignalId);
	if (signalIds.size === 0) return;

	await lockIdempotencyKey(tx, `deal-signals:${dealId}`);

	const deal = await tx.deal.findUnique({
		where: { id: dealId },
		select: { sourceSignalId: true, createdAt: true },
	});

	if (!deal) return;

	const sourced = await claimDealSource(tx, dealId, deal, contact);

	const { count } = await tx.dealSignal.createMany({
		data: [...signalIds].map((signalId) => ({
			dealId,
			signalId,
			kind:
				signalId === sourced
					? SignalLinkKind.SOURCED
					: SignalLinkKind.INFLUENCED,
		})),
		skipDuplicates: true,
	});

	if (count > 0 && !sourced) await touchDeals(tx, [dealId]);
}

export async function linkInfluencedSignal(
	tx: Tx,
	dealIds: string[],
	signalId: string,
): Promise<string[]> {
	const linked: string[] = [];

	for (const dealId of dealIds) {
		const { count } = await tx.dealSignal.createMany({
			data: [{ dealId, signalId, kind: SignalLinkKind.INFLUENCED }],
			skipDuplicates: true,
		});
		if (count > 0) linked.push(dealId);
	}

	await touchDeals(tx, linked);

	return linked;
}

export async function recordDeletedDealSignals(
	tx: Tx,
	where: Prisma.DealWhereInput,
): Promise<void> {
	const deals = await tx.deal.findMany({
		where: {
			AND: [
				where,
				{ OR: [{ sourceSignalId: { not: null } }, { signals: { some: {} } }] },
			],
		},
		select: {
			id: true,
			sourceSignalId: true,
			signals: { select: { signalId: true }, orderBy: { createdAt: "asc" } },
		},
	});

	if (deals.length === 0) return;

	await tx.deletedDealSignal.createMany({
		data: deals.map((deal) => ({
			dealId: deal.id,
			sourceSignalId: deal.sourceSignalId,
			signalIds: deal.signals.map((signal) => signal.signalId),
		})),
		skipDuplicates: true,
	});
}

async function claimDealSource(
	tx: Tx,
	dealId: string,
	deal: { sourceSignalId: string | null; createdAt: Date },
	contact: {
		sourceSignalId: string | null;
		sourceChannel: SourceChannel | null;
		createdAt: Date;
		signals: Array<{ signalId: string; createdAt: Date }>;
	},
): Promise<string | null> {
	if (deal.sourceSignalId || !contact.sourceSignalId) return null;

	const arrivedAt =
		contact.signals.find((signal) => signal.signalId === contact.sourceSignalId)
			?.createdAt ?? contact.createdAt;

	if (arrivedAt > deal.createdAt) return null;

	const { count } = await tx.deal.updateMany({
		where: { id: dealId, sourceSignalId: null },
		data: {
			sourceSignalId: contact.sourceSignalId,
			sourceChannel: contact.sourceChannel ?? SourceChannel.CLOSER_SIGNALS,
		},
	});

	return count > 0 ? contact.sourceSignalId : null;
}

async function touchDeals(tx: Tx, dealIds: string[]): Promise<void> {
	if (dealIds.length === 0) return;

	await tx.deal.updateMany({
		where: { id: { in: dealIds } },
		data: { updatedAt: new Date() },
	});
}
