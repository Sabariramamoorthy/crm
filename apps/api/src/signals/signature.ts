import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { z } from "zod";
import { SIGNALS } from "./signals-config";

const bufferedBody = z
	.object({
		body: z.union([
			z.string().transform((text) => Buffer.from(text, "utf8")),
			z.instanceof(Buffer),
		]),
	})
	.transform(({ body }) => body);

export function signBody(secret: string, body: Buffer | string): string {
	return createHmac("sha256", secret).update(body).digest("hex");
}

export function isValidSignature(
	secret: string,
	body: Buffer,
	header: string | undefined,
): boolean {
	const given = header?.trim().toLowerCase() ?? "";
	const hex = given.startsWith(SIGNALS.webhook.signaturePrefix)
		? given.slice(SIGNALS.webhook.signaturePrefix.length)
		: given;

	if (!/^[0-9a-f]{64}$/.test(hex)) return false;

	return timingSafeEqual(
		Buffer.from(hex, "hex"),
		Buffer.from(signBody(secret, body), "hex"),
	);
}

export async function readRawBody(
	request: IncomingMessage,
	limit: number = SIGNALS.webhook.maxBodyBytes,
): Promise<Buffer | null> {
	const buffered = bufferedBody.safeParse(request);

	if (buffered.success) {
		return buffered.data.length > limit ? null : buffered.data;
	}

	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let settled = false;

		const finish = (value: Buffer | null) => {
			if (settled) return;
			settled = true;
			resolve(value);
		};

		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				request.destroy();
				finish(null);
				return;
			}
			chunks.push(chunk);
		});

		request.on("end", () => finish(Buffer.concat(chunks)));
		request.on("error", () => finish(null));
	});
}
