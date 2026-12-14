import { describe, expect, it } from 'vitest';
import { SearchAppsDto } from '../dto/marketplace.dto';

const listing = {
  id: 'paid-app',
  urn: 'paid-app:ci-marketplace',
  name: 'Paid App',
  short_desc: 'Sold through the Portal',
  categories: ['utilities'],
  deprecated: false,
  created_at: 1700000000000,
  supported_architectures: ['amd64', 'arm64'],
  available: true,
};

describe('SearchAppsDto', () => {
  it('keeps the price model of each listing, so the iOS build can leave paid apps out', () => {
    const parsed = SearchAppsDto.schema.parse({ data: [{ ...listing, priceModel: 'paid' }], total: 1 });

    expect(parsed.data[0]?.priceModel).toBe('paid');
  });

  it('accepts a listing that carries no price model', () => {
    const parsed = SearchAppsDto.schema.parse({ data: [listing], total: 1 });

    expect(parsed.data[0]?.priceModel).toBeUndefined();
  });
});
