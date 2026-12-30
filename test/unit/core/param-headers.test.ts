/**
 * Unit tests for the Mcp-Param-* headers of requests that mcpc builds itself
 */

import { buildParamHeaders } from '../../../src/core/param-headers.js';

const annotated = (name: string, type = 'string'): object => ({ type, 'x-mcp-header': name });

describe('buildParamHeaders', () => {
  it('repeats annotated arguments at any depth, and nothing else', () => {
    const schema = {
      type: 'object',
      properties: {
        region: annotated('Region'),
        count: annotated('Count', 'integer'),
        dry: annotated('Dry', 'boolean'),
        missing: annotated('Missing'),
        empty: annotated('Empty'),
        plain: { type: 'string' },
        nested: { type: 'object', properties: { tenant: annotated('Tenant') } },
      },
    };
    const args = {
      region: 'eu',
      count: 3,
      dry: false,
      empty: null,
      plain: 'x',
      nested: { tenant: 't' },
    };
    expect(buildParamHeaders(schema, args)).toEqual({
      'Mcp-Param-Region': 'eu',
      'Mcp-Param-Count': '3',
      'Mcp-Param-Dry': 'false',
      'Mcp-Param-Tenant': 't',
    });
  });

  it.each([
    ['Žižkov', '=?base64?xb1pxb5rb3Y=?='],
    [' padded', '=?base64?IHBhZGRlZA==?='],
    ['a\r\nX-Evil: 1', '=?base64?YQ0KWC1FdmlsOiAx?='],
    ['=?base64?eA==?=', '=?base64?PT9iYXNlNjQ/ZUE9PT89?='],
    ['', '=?base64??='],
  ])('encodes %j', (value, header) => {
    const schema = { properties: { region: annotated('Region') } };
    expect(buildParamHeaders(schema, { region: value })).toEqual({ 'Mcp-Param-Region': header });
  });

  it('needs neither arguments nor a schema', () => {
    expect(buildParamHeaders({ properties: { region: annotated('Region') } }, undefined)).toEqual(
      {}
    );
    expect(buildParamHeaders(undefined, { region: 'eu' })).toEqual({});
  });
});
