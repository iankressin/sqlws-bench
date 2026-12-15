export type Clock = { nowNs(): bigint };

export type FetchFn = (request: Request) => Promise<Response>;
