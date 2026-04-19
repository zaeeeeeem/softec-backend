import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from '../../src/app.module';
import {
  cleanDatabase,
  setupTestDatabase,
  teardownTestDatabase,
  getTestPrismaClient,
} from '../helpers/test-database';
import { createTestApp, generateTestJWT, authHeader } from '../helpers/test-utils';
import {
  createTenantWithUser,
  createTestCustomer,
  createTestSupplier,
  createTestProduct,
  createTestPaymentAccount,
} from '../helpers/test-factories';
import { PrismaClient } from '@prisma/client';

describe('Search API (Integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let token: string;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    await setupTestDatabase();
    app = await createTestApp({ imports: [AppModule] });
    prisma = getTestPrismaClient();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const { tenant, user } = await createTenantWithUser(prisma);
    tenantId = tenant.id;
    userId = user.id;
    token = generateTestJWT({ userId, tenantId, email: user.email, role: user.role });
  });

  afterAll(async () => {
    await teardownTestDatabase();
    await app.close();
  });

  describe('GET /api/v1/search', () => {
    it('returns 401 when unauthenticated', async () => {
      await request(app.getHttpServer()).get('/api/v1/search?q=test').expect(401);
    });

    it('returns 400 when q is less than 2 chars', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/search?q=a')
        .set(authHeader(token))
        .expect(400);
    });

    it('returns 400 when q is empty', async () => {
      await request(app.getHttpServer())
        .get('/api/v1/search?q=')
        .set(authHeader(token))
        .expect(400);
    });

    it('returns 200 with empty results when nothing matches', async () => {
      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=zzznomatch')
        .set(authHeader(token))
        .expect(200);

      expect(res.body.results).toEqual([]);
    });

    it('returns 200 with empty results when all types are unknown', async () => {
      await createTestCustomer(prisma, tenantId, userId, { name: 'Ali Traders' });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=ali&types=invalid,garbage')
        .set(authHeader(token))
        .expect(200);

      expect(res.body.results).toEqual([]);
    });

    it('finds a customer by name', async () => {
      const customer = await createTestCustomer(prisma, tenantId, userId, {
        name: 'SearchCust Ali Traders',
        phone: '+923001110001',
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchCust+Ali')
        .set(authHeader(token))
        .expect(200);

      const result = res.body.results.find((r: any) => r.type === 'customer');
      expect(result).toBeDefined();
      expect(result.id).toBe(customer.id);
      expect(result.title).toBe('SearchCust Ali Traders');
      expect(result.status).toBe('ACTIVE');
      expect(result.meta.phone).toBe('+923001110001');
      expect(typeof result.meta.balance).toBe('number');
      expect(result.subtitle).toMatch(/^PKR/);
    });

    it('finds a supplier by name', async () => {
      const supplier = await createTestSupplier(prisma, tenantId, userId, {
        name: 'SearchSupp Ali Fabrics',
        phone: '+923001110002',
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchSupp+Ali')
        .set(authHeader(token))
        .expect(200);

      const result = res.body.results.find((r: any) => r.type === 'supplier');
      expect(result).toBeDefined();
      expect(result.id).toBe(supplier.id);
      expect(result.title).toBe('SearchSupp Ali Fabrics');
      expect(result.meta.phone).toBe('+923001110002');
      expect(result.subtitle).toMatch(/^PKR/);
    });

    it('finds a product by name', async () => {
      const product = await createTestProduct(prisma, tenantId, userId, {
        name: 'SearchProd Cotton Fabric',
        sku: 'SRCH-CF-001',
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchProd+Cotton')
        .set(authHeader(token))
        .expect(200);

      const result = res.body.results.find((r: any) => r.type === 'product');
      expect(result).toBeDefined();
      expect(result.id).toBe(product.id);
      expect(result.title).toBe('SearchProd Cotton Fabric');
      expect(result.meta.sku).toBe('SRCH-CF-001');
      expect(typeof result.meta.stock).toBe('number');
      expect(result.subtitle).toContain('SKU: SRCH-CF-001');
      expect(result.subtitle).toContain('Stock:');
    });

    it('finds a product by sku', async () => {
      const product = await createTestProduct(prisma, tenantId, userId, {
        name: 'Some Product',
        sku: 'SRCH-SKU-XYZ',
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SRCH-SKU')
        .set(authHeader(token))
        .expect(200);

      const result = res.body.results.find((r: any) => r.type === 'product');
      expect(result).toBeDefined();
      expect(result.id).toBe(product.id);
    });

    it('finds a payment account by name', async () => {
      const account = await createTestPaymentAccount(prisma, tenantId, userId, {
        name: 'SearchAcct HBL Main',
        type: 'BANK',
      });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchAcct+HBL')
        .set(authHeader(token))
        .expect(200);

      const result = res.body.results.find((r: any) => r.type === 'account');
      expect(result).toBeDefined();
      expect(result.id).toBe(account.id);
      expect(result.title).toBe('SearchAcct HBL Main');
      expect(result.meta.accountType).toBe('BANK');
      expect(typeof result.meta.balance).toBe('number');
      expect(result.subtitle).toMatch(/^PKR/);
    });

    it('filters to customers only when types=customers', async () => {
      await createTestCustomer(prisma, tenantId, userId, { name: 'SearchOnly Customer' });
      await createTestSupplier(prisma, tenantId, userId, { name: 'SearchOnly Supplier' });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchOnly&types=customers')
        .set(authHeader(token))
        .expect(200);

      expect(res.body.results.every((r: any) => r.type === 'customer')).toBe(true);
      expect(res.body.results.some((r: any) => r.type === 'supplier')).toBe(false);
    });

    it('filters to customers and suppliers when types=customers,suppliers', async () => {
      await createTestCustomer(prisma, tenantId, userId, { name: 'SearchMulti Customer' });
      await createTestSupplier(prisma, tenantId, userId, { name: 'SearchMulti Supplier' });
      await createTestProduct(prisma, tenantId, userId, { name: 'SearchMulti Product' });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=SearchMulti&types=customers,suppliers')
        .set(authHeader(token))
        .expect(200);

      const types = res.body.results.map((r: any) => r.type);
      expect(types).toContain('customer');
      expect(types).toContain('supplier');
      expect(types).not.toContain('product');
      expect(types).not.toContain('account');
    });

    it('respects limit per type', async () => {
      // Create 3 customers that all match "LimitTest"
      await Promise.all([
        createTestCustomer(prisma, tenantId, userId, { name: 'LimitTest Alpha', phone: '+923001110010' }),
        createTestCustomer(prisma, tenantId, userId, { name: 'LimitTest Beta', phone: '+923001110011' }),
        createTestCustomer(prisma, tenantId, userId, { name: 'LimitTest Gamma', phone: '+923001110012' }),
      ]);

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=LimitTest&types=customers&limit=2')
        .set(authHeader(token))
        .expect(200);

      expect(res.body.results.length).toBeLessThanOrEqual(2);
    });

    it('returns results in order: customers, suppliers, products, accounts', async () => {
      await createTestCustomer(prisma, tenantId, userId, { name: 'OrderTest Customer' });
      await createTestSupplier(prisma, tenantId, userId, { name: 'OrderTest Supplier' });
      await createTestProduct(prisma, tenantId, userId, { name: 'OrderTest Product' });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=OrderTest')
        .set(authHeader(token))
        .expect(200);

      const types = res.body.results.map((r: any) => r.type);
      const customerIdx = types.indexOf('customer');
      const supplierIdx = types.indexOf('supplier');
      const productIdx = types.indexOf('product');

      expect(customerIdx).toBeLessThan(supplierIdx);
      expect(supplierIdx).toBeLessThan(productIdx);
    });

    it('does not return results from another tenant', async () => {
      const { tenant: otherTenant, user: otherUser } = await createTenantWithUser(prisma, {
        tenantName: 'Other Tenant',
      });
      await createTestCustomer(prisma, otherTenant.id, otherUser.id, { name: 'TenantIso Customer' });

      const res = await request(app.getHttpServer())
        .get('/api/v1/search?q=TenantIso')
        .set(authHeader(token))
        .expect(200);

      expect(res.body.results).toEqual([]);
    });
  });
});
