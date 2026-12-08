export interface CapturedRequest {
	method: string;
	path: string;
	body: Record<string, unknown>;
	headers: Headers;
}

export function createMockWebhook(respond: (request: CapturedRequest) => Response | Promise<Response>) {
	const requests: CapturedRequest[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
			const captured: CapturedRequest = {
				method: request.method,
				path: url.pathname,
				body,
				headers: request.headers,
			};
			requests.push(captured);
			return respond(captured);
		},
	});
	return {
		requests,
		webhookUrl: `http://127.0.0.1:${server.port}/hooks/whk_test`,
		stop: () => server.stop(true),
	};
}
