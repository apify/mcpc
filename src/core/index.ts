/**
 * Core MCP protocol implementation module
 * Provides runtime-agnostic MCP client and transport layers
 */

// Export client wrapper
export * from './mcp-client.js';

// Export transports
export * from './transports.js';

// Export factory functions
export * from './factory.js';

// Export client capabilities builder
export * from './capabilities.js';

// Export protocol version constants and helpers
export * from './protocol.js';

// Export the per-request timeout scope
export * from './request-timeout.js';

// Export the official MCP extension registry
export * from './extensions.js';

// Export the elicitation types and the exchange that answers them
export * from './input-flow.js';
