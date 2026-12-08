FROM oven/bun:1.3.7-slim

LABEL org.opencontainers.image.source="https://github.com/M1Vj/edgarpulse-mcp"
LABEL org.opencontainers.image.description="SEC EDGAR filings, XBRL financials, 8-K flags and GLEIF LEI verification MCP server."
LABEL org.opencontainers.image.licenses="MIT"
LABEL io.modelcontextprotocol.server.name="io.github.M1Vj/edgarpulse-mcp"

WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY LICENSE ./LICENSE
COPY packages ./packages
COPY apps ./apps

RUN bun install --frozen-lockfile --production

ENTRYPOINT ["bun", "apps/cli/src/cli.ts", "mcp-stdio"]
