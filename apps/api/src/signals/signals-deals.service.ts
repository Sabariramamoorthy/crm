import { type Db, DealStage, type Prisma } from "@crm/db";
import { LOSING_DEAL_STAGES } from "@crm/db/deal-stage";
import { BadRequestException, Injectable } from "@nestjs/common";
import { InjectDatabase } from "../database/database.constants";
import type {
	DealsUpdatedSince,
	DealsUpdatedSinceInput,
	SignalDeal,
} from "./signals.contracts";

type Position = { at: Date; id: string | null };

type Row = { at: Date; deal: SignalDeal };

const LOSING = new Set<DealStage>(LOSING_DEAL_STAGES);

function statusOf(stage: DealStage): "open" | "won" | "lost" {
	if (stage === DealStage.CLOSED_WON) return "won";
	return LOSING.has(stage) ? "lost" : "open";
}

function encodeCursor(row: Row): string {
	return Buffer.from(`${row.at.toISOString()}|${row.deal.id}`).toString(
		"base64url",
	);
}

function decodeCursor(cursor: string): Position {
	const [iso, id] = Buffer.from(cursor, "base64url")
		.toString("utf8")
		.split("|");
	const at = new Date(iso ?? "");

	if (!id || Number.isNaN(at.getTime())) {
		throw new BadRequestException("That cursor is not one this API issued.");
	}

	return { at, id };
}

@Injectable()
export class SignalsDealsService {
	constructor(@InjectDatabase() private readonly db: Db) {}

	async updatedSince(
		input: DealsUpdatedSinceInput,
	): Promise<DealsUpdatedSince> {
		const position: Position = input.cursor
			? decodeCursor(input.cursor)
			: { at: new Date(input.since), id: null };
		const take = input.limit + 1;

		const [live, deleted] = await Promise.all([
			this.live(position, take),
			this.deleted(position, take),
		]);

		const rows = [...live, ...deleted].sort(
			(a, b) =>
				a.at.getTime() - b.at.getTime() || a.deal.id.localeCompare(b.deal.id),
		);
		const page = rows.slice(0, input.limit);
		const last = page.at(-1);

		return {
			deals: page.map((row) => row.deal),
			next_cursor:
				rows.length > input.limit && last ? encodeCursor(last) : null,
		};
	}

	private async live(position: Position, take: number): Promise<Row[]> {
		const after: Prisma.DealWhereInput = position.id
			? {
					OR: [
						{ updatedAt: { gt: position.at } },
						{ updatedAt: position.at, id: { gt: position.id } },
					],
				}
			: { updatedAt: { gte: position.at } };

		const deals = await this.db.deal.findMany({
			where: {
				AND: [
					after,
					{
						OR: [{ sourceSignalId: { not: null } }, { signals: { some: {} } }],
					},
				],
			},
			orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
			take,
			select: {
				id: true,
				stage: true,
				amount: true,
				currency: true,
				closedAt: true,
				updatedAt: true,
				archivedAt: true,
				sourceSignalId: true,
				signals: {
					select: { signalId: true },
					orderBy: { createdAt: "asc" },
				},
			},
		});

		return deals.map((deal) => ({
			at: deal.updatedAt,
			deal: {
				id: deal.id,
				stage: deal.stage,
				status: statusOf(deal.stage),
				amount: deal.amount?.toNumber() ?? null,
				currency: deal.currency,
				closed_at: deal.closedAt?.toISOString() ?? null,
				updated_at: deal.updatedAt.toISOString(),
				deleted: deal.archivedAt !== null,
				source_signal_id: deal.sourceSignalId,
				signal_ids: deal.signals.map((signal) => signal.signalId),
			},
		}));
	}

	private async deleted(position: Position, take: number): Promise<Row[]> {
		const after: Prisma.DeletedDealSignalWhereInput = position.id
			? {
					OR: [
						{ deletedAt: { gt: position.at } },
						{ deletedAt: position.at, dealId: { gt: position.id } },
					],
				}
			: { deletedAt: { gte: position.at } };

		const tombstones = await this.db.deletedDealSignal.findMany({
			where: after,
			orderBy: [{ deletedAt: "asc" }, { dealId: "asc" }],
			take,
		});

		return tombstones.map((tombstone) => ({
			at: tombstone.deletedAt,
			deal: {
				id: tombstone.dealId,
				stage: null,
				status: null,
				amount: null,
				currency: null,
				closed_at: null,
				updated_at: tombstone.deletedAt.toISOString(),
				deleted: true,
				source_signal_id: tombstone.sourceSignalId,
				signal_ids: tombstone.signalIds,
			},
		}));
	}
}
