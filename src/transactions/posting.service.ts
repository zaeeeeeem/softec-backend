import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, TransactionType } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AccountsService } from '../accounts/accounts.service';
import { getContext } from '../common/request-context';
import { PostTransactionDto } from './dto/post-transaction.dto';
import { PaymentAllocationItemDto } from './dto/payment-allocation-item.dto';
import {
  calculateEffectiveUnitCost,
  calculateWeightedAvgCost,
  calculateReturnAvgCost,
} from './posting-calculations';

@Injectable()
export class PostingService {
  constructor(
    private prisma: PrismaService,
    private accounts: AccountsService,
  ) {}

  async post(
    transactionId: string,
    dto: PostTransactionDto,
    tenantId: string,
    userId: string,
  ) {
    const retryDelaysMs = [0, 10, 25];

    for (let attempt = 0; attempt < retryDelaysMs.length; attempt += 1) {
      try {
        if (retryDelaysMs[attempt] > 0) {
          await this.delay(retryDelaysMs[attempt]);
        }
        return await this.executePostTransaction(transactionId, dto, tenantId, userId);
      } catch (err: any) {
        if (!this.isSerializationConflict(err)) throw err;
        if (attempt === retryDelaysMs.length - 1) {
          throw new ConflictException('Serialization conflict, please retry');
        }
      }
    }
  }

  private async executePostTransaction(
    transactionId: string,
    dto: PostTransactionDto,
    tenantId: string,
    userId: string,
  ) {
    return this.prisma.$transaction(
      async (tx) => {
        const txn = await tx.transaction.findFirst({
          where: { id: transactionId, tenantId },
          include: { transactionLines: { include: { variant: true } } },
        });

        if (!txn) throw new NotFoundException('Transaction not found');

        // Idempotency: already POSTED with same key → return existing (200)
        if (txn.status === 'POSTED') {
          if (txn.idempotencyKey === dto.idempotencyKey) {
            return this.fetchFullTransaction(tx, transactionId, tenantId);
          }
          throw new ConflictException(
            'Transaction already posted with a different idempotency key',
          );
        }

        if (txn.status !== 'DRAFT') {
          throw new BadRequestException('Transaction is not in DRAFT status');
        }

        const keyConflict = await tx.transaction.findFirst({
          where: {
            tenantId,
            idempotencyKey: dto.idempotencyKey,
            NOT: { id: transactionId },
          },
        });
        if (keyConflict) {
          throw new ConflictException('Idempotency key already used on a different transaction');
        }

        // Validate payment fields
        const paymentAmount =
          txn.type === 'PURCHASE' ? (dto.paidNow ?? 0) : (dto.receivedNow ?? 0);

        if (paymentAmount > 0) {
          if (!dto.paymentAccountId) {
            throw new BadRequestException(
              'paymentAccountId is required when paidNow/receivedNow > 0',
            );
          }
          if (paymentAmount > txn.totalAmount) {
            throw new BadRequestException('Payment amount exceeds transaction total');
          }
          const account = await tx.paymentAccount.findFirst({
            where: { id: dto.paymentAccountId, tenantId },
          });
          if (!account || account.status !== 'ACTIVE') {
            throw new UnprocessableEntityException(
              'Payment account not found or inactive',
            );
          }
        }

        if (txn.type === 'PURCHASE') {
          return this.postPurchase(tx, txn, dto, userId, paymentAmount);
        } else if (txn.type === 'SALE') {
          return this.postSale(tx, txn, dto, userId, paymentAmount);
        } else if (txn.type === 'SUPPLIER_PAYMENT') {
          return this.postSupplierPayment(tx, txn, dto, userId);
        } else if (txn.type === 'CUSTOMER_PAYMENT') {
          return this.postCustomerPayment(tx, txn, dto, userId);
        } else if (txn.type === 'SUPPLIER_RETURN') {
          return this.postSupplierReturn(tx, txn, dto, userId);
        } else if (txn.type === 'CUSTOMER_RETURN') {
          return this.postCustomerReturn(tx, txn, dto, userId);
        } else if (txn.type === 'INTERNAL_TRANSFER') {
          return this.postInternalTransfer(tx, txn, dto, userId);
        } else if (txn.type === 'ADJUSTMENT') {
          return this.postAdjustment(tx, txn, dto, userId);
        } else {
          throw new BadRequestException(`Transaction type ${txn.type} cannot be posted`);
        }
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        timeout: 10000,
      },
    );
  }

  // ─── PURCHASE ────────────────────────────────────────────────────────────────

  private async postPurchase(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
    paidNow: number,
  ) {
    const entryDate = new Date(txn.transactionDate);

    // 1. Capture pre-posting stock for each variant (status still DRAFT → lines not counted)
    const preStocks = new Map<string, number>();
    for (const line of txn.transactionLines) {
      preStocks.set(line.variantId, await this.calculateVariantStock(tx, txn.tenantId, line.variantId));
    }

    // 2. Generate document number
    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'PURCHASE', entryDate.getFullYear(),
    );

    // 3. Update transaction to POSTED
    await tx.transaction.update({
      where: { id: txn.id },
      data: {
        status: 'POSTED',
        documentNumber,
        series,
        paidNow,
        postedAt: new Date(),
        idempotencyKey: dto.idempotencyKey,
        ...(paidNow > 0 && { fromPaymentAccountId: dto.paymentAccountId }),
      },
    });

    // 4. Update avgCost per variant (uses preStocks captured before posting)
    for (const line of txn.transactionLines) {
      const preStock = preStocks.get(line.variantId) ?? 0;
      const effectiveUnitCost = calculateEffectiveUnitCost(
        Number(line.lineTotal),
        Number(line.quantity),
        Number(line.unitCost ?? 0),
      );
      const newAvg = calculateWeightedAvgCost(
        preStock,
        line.variant.avgCost,
        line.quantity,
        effectiveUnitCost,
      );
      await tx.productVariant.update({
        where: { id: line.variantId },
        data: { avgCost: newAvg },
      });
    }

    // 5. Build JE lines
    //    DR: INV per line (lineTotal), DR: Delivery expense (if > 0)
    //    CR: AP/1100 control account (totalAmount) tagged with supplierId
    //    + if paidNow > 0: DR AP (paidNow), CR CASH (paidNow)
    const apAccount  = await this.accounts.byNumber(tx, txn.tenantId, '2000');
    const invControl = await this.accounts.byNumber(tx, txn.tenantId, '1200');
    const jeLines: Array<{ accountId: string; debit: number; credit: number; description?: string; supplierId?: string; variantId?: string; paymentAccountId?: string }> = [];

    for (const line of txn.transactionLines) {
      jeLines.push({ accountId: invControl.id, debit: line.lineTotal, credit: 0, variantId: line.variantId });
    }

    if (txn.deliveryFee > 0) {
      const deliveryAccount = await this.accounts.byNumber(tx, txn.tenantId, '6001');
      jeLines.push({ accountId: deliveryAccount.id, debit: txn.deliveryFee, credit: 0, description: 'Delivery expense' });
    }

    jeLines.push({ accountId: apAccount.id, debit: 0, credit: txn.totalAmount, supplierId: txn.supplierId });

    if (paidNow > 0) {
      const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');
      jeLines.push({ accountId: apAccount.id, debit: paidNow, credit: 0, description: 'Payment on purchase', supplierId: txn.supplierId });
      jeLines.push({ accountId: cashControl.id, debit: 0, credit: paidNow, description: 'Payment on purchase', paymentAccountId: dto.paymentAccountId });
    }

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Purchase - ${documentNumber}`,
      lines: jeLines,
    });

    // 6. Self-allocation if paidNow > 0
    if (paidNow > 0) {
      await tx.allocation.create({
        data: {
          tenantId: txn.tenantId,
          paymentTransactionId: txn.id,
          appliesToTransactionId: txn.id,
          amountApplied: paidNow,
          createdBy: userId,
        },
      });
    }

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── SALE ─────────────────────────────────────────────────────────────────────

  private async postSale(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
    receivedNow: number,
  ) {
    const entryDate = new Date(txn.transactionDate);

    // 1. Check stock (before posting — lines not yet counted as POSTED)
    const stockErrors: Array<{ variantId: string; available: number; required: number }> = [];
    for (const line of txn.transactionLines) {
      const stock = await this.calculateVariantStock(tx, txn.tenantId, line.variantId);
      if (stock < line.quantity) {
        stockErrors.push({ variantId: line.variantId, available: stock, required: line.quantity });
      }
    }
    if (stockErrors.length > 0) {
      throw new UnprocessableEntityException({
        message: 'Insufficient stock for one or more variants',
        errors: stockErrors,
      });
    }

    // 2. Generate document number
    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'SALE', entryDate.getFullYear(),
    );

    // 3. Update transaction to POSTED
    await tx.transaction.update({
      where: { id: txn.id },
      data: {
        status: 'POSTED',
        documentNumber,
        series,
        paidNow: receivedNow,
        postedAt: new Date(),
        idempotencyKey: dto.idempotencyKey,
        ...(receivedNow > 0 && { toPaymentAccountId: dto.paymentAccountId }),
      },
    });

    // 4. Build JE lines
    //    DR: AR/1100 control account (totalAmount) tagged with customerId
    //    DR: COGS = sum(qty * avgCost)
    //    CR: INV per line = qty * avgCost, CR: Revenue (4000) = totalAmount
    //    + if receivedNow > 0: DR CASH (receivedNow), CR AR (receivedNow)
    const arAccount      = await this.accounts.byNumber(tx, txn.tenantId, '1100');
    const cogsAccount    = await this.accounts.byNumber(tx, txn.tenantId, '5000');
    const revenueAccount = await this.accounts.byNumber(tx, txn.tenantId, '4000');
    const invControl     = await this.accounts.byNumber(tx, txn.tenantId, '1200');

    const jeLines: Array<{ accountId: string; debit: number; credit: number; description?: string; customerId?: string; variantId?: string; paymentAccountId?: string }> = [];
    jeLines.push({ accountId: arAccount.id, debit: txn.totalAmount, credit: 0, customerId: txn.customerId });

    let totalCogs = 0;
    for (const line of txn.transactionLines) {
      const lineCogs = line.quantity * line.variant.avgCost;
      totalCogs += lineCogs;
      jeLines.push({ accountId: invControl.id, debit: 0, credit: lineCogs, variantId: line.variantId });
    }

    jeLines.push({ accountId: cogsAccount.id, debit: totalCogs, credit: 0 });
    jeLines.push({ accountId: revenueAccount.id, debit: 0, credit: txn.totalAmount });

    if (receivedNow > 0) {
      const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');
      jeLines.push({ accountId: cashControl.id, debit: receivedNow, credit: 0, description: 'Payment on sale', paymentAccountId: dto.paymentAccountId });
      jeLines.push({ accountId: arAccount.id, debit: 0, credit: receivedNow, description: 'Payment on sale', customerId: txn.customerId });
    }

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Sale - ${documentNumber}`,
      lines: jeLines,
    });

    // 5. Self-allocation if receivedNow > 0
    if (receivedNow > 0) {
      await tx.allocation.create({
        data: {
          tenantId: txn.tenantId,
          paymentTransactionId: txn.id,
          appliesToTransactionId: txn.id,
          amountApplied: receivedNow,
          createdBy: userId,
        },
      });
    }

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── SUPPLIER PAYMENT ─────────────────────────────────────────────────────────

  private async postSupplierPayment(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    const entryDate = new Date(txn.transactionDate);

    if (!txn.fromPaymentAccountId) {
      throw new BadRequestException('Payment account missing on transaction');
    }

    // Revalidate supplier and payment account are still ACTIVE
    const supplier = await tx.supplier.findFirst({ where: { id: txn.supplierId, tenantId: txn.tenantId } });
    if (!supplier || supplier.status !== 'ACTIVE') {
      throw new BadRequestException('Supplier is not active');
    }
    const paymentAccount = await tx.paymentAccount.findFirst({
      where: { id: txn.fromPaymentAccountId, tenantId: txn.tenantId },
    });
    if (!paymentAccount || paymentAccount.status !== 'ACTIVE') {
      throw new BadRequestException('Payment account is not active');
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'SUPPLIER_PAYMENT', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // DR: AP/2000 control account (supplierId tagged), CR: CASH/1000 control account (paymentAccountId tagged)
    const apAccount   = await this.accounts.byNumber(tx, txn.tenantId, '2000');
    const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Supplier Payment - ${documentNumber}`,
      lines: [
        { accountId: apAccount.id,   debit: txn.totalAmount, credit: 0,               supplierId: txn.supplierId },
        { accountId: cashControl.id, debit: 0,               credit: txn.totalAmount, paymentAccountId: txn.fromPaymentAccountId },
      ],
    });

    if (dto.allocations && dto.allocations.length > 0) {
      await this.applyManualAllocations(tx, txn, dto.allocations, userId, 'PURCHASE');
    } else {
      await this.autoAllocate(tx, txn, userId, 'PURCHASE');
    }

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── CUSTOMER PAYMENT ─────────────────────────────────────────────────────────

  private async postCustomerPayment(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    const entryDate = new Date(txn.transactionDate);

    if (!txn.fromPaymentAccountId) {
      throw new BadRequestException('Payment account missing on transaction');
    }

    // Revalidate customer and payment account are still ACTIVE
    const customer = await tx.customer.findFirst({ where: { id: txn.customerId, tenantId: txn.tenantId } });
    if (!customer || customer.status !== 'ACTIVE') {
      throw new BadRequestException('Customer is not active');
    }
    const paymentAccount = await tx.paymentAccount.findFirst({
      where: { id: txn.fromPaymentAccountId, tenantId: txn.tenantId },
    });
    if (!paymentAccount || paymentAccount.status !== 'ACTIVE') {
      throw new BadRequestException('Payment account is not active');
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'CUSTOMER_PAYMENT', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // DR: CASH/1000 control account (paymentAccountId tagged), CR: AR/1100 control account (customerId tagged)
    const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');
    const arAccount   = await this.accounts.byNumber(tx, txn.tenantId, '1100');

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Customer Payment - ${documentNumber}`,
      lines: [
        { accountId: cashControl.id, debit: txn.totalAmount, credit: 0,               paymentAccountId: txn.fromPaymentAccountId },
        { accountId: arAccount.id,   debit: 0,               credit: txn.totalAmount, customerId: txn.customerId },
      ],
    });

    if (dto.allocations && dto.allocations.length > 0) {
      await this.applyManualAllocations(tx, txn, dto.allocations, userId, 'SALE');
    } else {
      await this.autoAllocate(tx, txn, userId, 'SALE');
    }

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── SUPPLIER RETURN ──────────────────────────────────────────────────────────

  private async postSupplierReturn(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    const entryDate = new Date(txn.transactionDate);

    const lines = await tx.transactionLine.findMany({
      where: { transactionId: txn.id },
      include: { variant: true },
    });

    // Aggregate return quantities per source line to prevent over-return via duplicates
    const aggregatedReturnQty = new Map<string, number>();
    for (const line of lines) {
      if (!line.sourceTransactionLineId) continue;
      aggregatedReturnQty.set(
        line.sourceTransactionLineId,
        (aggregatedReturnQty.get(line.sourceTransactionLineId) ?? 0) + line.quantity,
      );
    }

    // Re-validate returnableQty within Serializable tx
    for (const [sourceLineId, totalQty] of aggregatedReturnQty) {
      const returnableQty = await this.getReturnableQty(tx, sourceLineId, txn.tenantId);
      if (totalQty > returnableQty) {
        throw new UnprocessableEntityException(
          `Return quantity ${totalQty} exceeds returnable ${returnableQty} for line ${sourceLineId}`,
        );
      }
    }

    // Stock check (before posting — lines not yet counted as POSTED)
    for (const line of lines) {
      const currentStock = await this.calculateVariantStock(tx, txn.tenantId, line.variantId);
      if (currentStock < line.quantity) {
        throw new UnprocessableEntityException(
          `Insufficient stock for variant ${line.variantId}: available ${currentStock}, required ${line.quantity}`,
        );
      }
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'SUPPLIER_RETURN', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // DR: AP/2000 control account (supplierId tagged), CR: INV/1200 control account per line (variantId tagged)
    const apAccount  = await this.accounts.byNumber(tx, txn.tenantId, '2000');
    const invControl = await this.accounts.byNumber(tx, txn.tenantId, '1200');
    const jeLines: Array<{ accountId: string; debit: number; credit: number; supplierId?: string; variantId?: string }> = [];
    jeLines.push({ accountId: apAccount.id, debit: txn.totalAmount, credit: 0, supplierId: txn.supplierId });

    for (const line of lines) {
      jeLines.push({ accountId: invControl.id, debit: 0, credit: line.lineTotal, variantId: line.variantId });
    }

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Supplier Return - ${documentNumber}`,
      lines: jeLines,
    });

    await this.autoAllocateReturnToSourceDocuments(tx, txn, lines, userId, 'PURCHASE');

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── CUSTOMER RETURN ──────────────────────────────────────────────────────────

  private async postCustomerReturn(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    const entryDate = new Date(txn.transactionDate);

    const lines = await tx.transactionLine.findMany({
      where: { transactionId: txn.id },
      include: { variant: true },
    });

    if (!dto.returnHandling) {
      throw new BadRequestException(
        'returnHandling is required for CUSTOMER_RETURN posting: REFUND_NOW or STORE_CREDIT',
      );
    }

    // Aggregate return quantities per source line
    const aggregatedReturnQty = new Map<string, number>();
    for (const line of lines) {
      if (!line.sourceTransactionLineId) continue;
      aggregatedReturnQty.set(
        line.sourceTransactionLineId,
        (aggregatedReturnQty.get(line.sourceTransactionLineId) ?? 0) + line.quantity,
      );
    }

    for (const [sourceLineId, totalQty] of aggregatedReturnQty) {
      const returnableQty = await this.getReturnableQty(tx, sourceLineId, txn.tenantId);
      if (totalQty > returnableQty) {
        throw new UnprocessableEntityException(
          `Return quantity ${totalQty} exceeds returnable ${returnableQty} for line ${sourceLineId}`,
        );
      }
    }

    // Capture preStock per variant BEFORE posting (for avgCost update)
    const preStocks = new Map<string, number>();
    for (const line of lines) {
      if (!preStocks.has(line.variantId)) {
        preStocks.set(line.variantId, await this.calculateVariantStock(tx, txn.tenantId, line.variantId));
      }
    }

    if (dto.returnHandling === 'REFUND_NOW') {
      if (!dto.paymentAccountId) {
        throw new BadRequestException(
          'paymentAccountId is required when returnHandling is REFUND_NOW',
        );
      }
      const account = await tx.paymentAccount.findFirst({
        where: { id: dto.paymentAccountId, tenantId: txn.tenantId },
      });
      if (!account || account.status !== 'ACTIVE') {
        throw new UnprocessableEntityException('Payment account not found or inactive');
      }
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'CUSTOMER_RETURN', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // Update avgCost (returning items doesn't change avgCost, but call for correctness)
    for (const line of lines) {
      const stockBeforeReturn = preStocks.get(line.variantId) ?? 0;
      const newAvg = calculateReturnAvgCost(stockBeforeReturn, line.variant.avgCost, line.quantity);
      await tx.productVariant.update({
        where: { id: line.variantId },
        data: { avgCost: newAvg },
      });
    }

    // Build JE lines
    //   DR: INV per line (qty * avgCost), DR: Sales Returns (4100) = totalAmount
    //   CR: COGS (5000) = sum(qty * avgCost), CR: AR/1100 or CASH depending on returnHandling
    const salesReturnAccount = await this.accounts.byNumber(tx, txn.tenantId, '4100');
    const cogsAccount        = await this.accounts.byNumber(tx, txn.tenantId, '5000');
    const invControl         = await this.accounts.byNumber(tx, txn.tenantId, '1200');

    const jeLines: Array<{ accountId: string; debit: number; credit: number; description?: string; customerId?: string; variantId?: string; paymentAccountId?: string }> = [];
    let totalCogs = 0;

    for (const line of lines) {
      const lineCogs = line.quantity * line.variant.avgCost;
      totalCogs += lineCogs;
      jeLines.push({ accountId: invControl.id, debit: lineCogs, credit: 0, variantId: line.variantId });
    }

    jeLines.push({ accountId: cogsAccount.id, debit: 0, credit: totalCogs });
    jeLines.push({ accountId: salesReturnAccount.id, debit: txn.totalAmount, credit: 0 });

    if (dto.returnHandling === 'REFUND_NOW') {
      const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');
      jeLines.push({ accountId: cashControl.id, debit: 0, credit: txn.totalAmount, description: 'Refund', paymentAccountId: dto.paymentAccountId });
    } else {
      // STORE_CREDIT: reduce AR/1100 control account (customerId tagged)
      const arAccount = await this.accounts.byNumber(tx, txn.tenantId, '1100');
      jeLines.push({ accountId: arAccount.id, debit: 0, credit: txn.totalAmount, description: 'Store credit', customerId: txn.customerId });
    }

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Customer Return - ${documentNumber}`,
      lines: jeLines,
    });

    await this.autoAllocateReturnToSourceDocuments(tx, txn, lines, userId, 'SALE');

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── INTERNAL TRANSFER ────────────────────────────────────────────────────────

  private async postInternalTransfer(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    const entryDate = new Date(txn.transactionDate);

    if (!txn.fromPaymentAccountId || !txn.toPaymentAccountId) {
      throw new BadRequestException('Transfer accounts missing on transaction');
    }

    const fromAccount = await tx.paymentAccount.findFirst({
      where: { id: txn.fromPaymentAccountId, tenantId: txn.tenantId },
    });
    if (!fromAccount || fromAccount.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('From payment account not found or inactive');
    }
    const toAccount = await tx.paymentAccount.findFirst({
      where: { id: txn.toPaymentAccountId, tenantId: txn.tenantId },
    });
    if (!toAccount || toAccount.status !== 'ACTIVE') {
      throw new UnprocessableEntityException('To payment account not found or inactive');
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'INTERNAL_TRANSFER', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // DR: CASH/1000 (toPaymentAccountId tagged), CR: CASH/1000 (fromPaymentAccountId tagged)
    const cashControl = await this.accounts.byNumber(tx, txn.tenantId, '1000');

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Internal Transfer - ${documentNumber}`,
      lines: [
        { accountId: cashControl.id, debit: txn.totalAmount, credit: 0,               description: 'Transfer in',  paymentAccountId: txn.toPaymentAccountId },
        { accountId: cashControl.id, debit: 0,               credit: txn.totalAmount, description: 'Transfer out', paymentAccountId: txn.fromPaymentAccountId },
      ],
    });

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── ADJUSTMENT ───────────────────────────────────────────────────────────────

  private async postAdjustment(
    tx: any,
    txn: any,
    dto: PostTransactionDto,
    userId: string,
  ) {
    // Only OWNER or ADMIN can post adjustments
    const userRole = getContext()?.userRole;
    if (userRole !== 'OWNER' && userRole !== 'ADMIN') {
      throw new ForbiddenException('Only OWNER or ADMIN can post adjustments');
    }

    const entryDate = new Date(txn.transactionDate);

    const lines = await tx.transactionLine.findMany({
      where: { transactionId: txn.id },
      include: { variant: true },
    });

    // Collect per-line data (validation + preStock) BEFORE updating to POSTED
    type LineData = {
      line: any;
      direction: 'IN' | 'OUT';
      unitCostAtTime: number;
      lineTotal: number;
      newAvgCost?: number;
    };
    const lineData: LineData[] = [];

    for (const line of lines) {
      const metadata = this.parseAdjustmentMetadata(line.description);
      const direction = metadata.direction;

      const currentVariant = await tx.productVariant.findFirst({
        where: { id: line.variantId, tenantId: txn.tenantId },
      });
      if (!currentVariant) throw new NotFoundException(`Variant ${line.variantId} not found`);

      if (direction === 'OUT') {
        const currentStock = await this.calculateVariantStock(tx, txn.tenantId, line.variantId);
        if (currentStock < line.quantity) {
          throw new UnprocessableEntityException(
            `Insufficient stock for variant ${line.variantId}: available ${currentStock}, required ${line.quantity}`,
          );
        }
        const unitCostAtTime = currentVariant.avgCost;
        lineData.push({ line, direction: 'OUT', unitCostAtTime, lineTotal: line.quantity * unitCostAtTime });
      } else {
        if (metadata.unitCost === undefined) {
          throw new BadRequestException(
            `unitCost is required for inbound adjustment on variant ${line.variantId}`,
          );
        }
        const preStock = await this.calculateVariantStock(tx, txn.tenantId, line.variantId);
        const unitCostAtTime = metadata.unitCost;
        const newAvgCost = calculateWeightedAvgCost(
          preStock, currentVariant.avgCost, line.quantity, unitCostAtTime,
        );
        lineData.push({
          line, direction: 'IN', unitCostAtTime, lineTotal: line.quantity * unitCostAtTime, newAvgCost,
        });
      }
    }

    const { documentNumber, series } = await this.generateDocumentNumber(
      tx, txn.tenantId, 'ADJUSTMENT', entryDate.getFullYear(),
    );

    await tx.transaction.update({
      where: { id: txn.id },
      data: { status: 'POSTED', documentNumber, series, postedAt: new Date(), idempotencyKey: dto.idempotencyKey },
    });

    // Update line amounts + avgCosts + build JE
    let adjustmentTotal = 0;
    const jeLines: Array<{ accountId: string; debit: number; credit: number; description?: string; variantId?: string }> = [];

    for (const { line, direction, unitCostAtTime, lineTotal, newAvgCost } of lineData) {
      adjustmentTotal += lineTotal;

      await tx.transactionLine.update({
        where: { id: line.id },
        data: { unitCost: unitCostAtTime, lineTotal, costTotal: lineTotal },
      });

      if (direction === 'IN' && newAvgCost !== undefined) {
        await tx.productVariant.update({
          where: { id: line.variantId },
          data: { avgCost: newAvgCost },
        });
      }

      const invControl = await this.accounts.byNumber(tx, txn.tenantId, '1200');

      if (direction === 'IN') {
        const gainAccount = await this.accounts.byNumber(tx, txn.tenantId, '4200');
        jeLines.push({ accountId: invControl.id, debit: lineTotal, credit: 0, variantId: line.variantId });
        jeLines.push({ accountId: gainAccount.id, debit: 0, credit: lineTotal });
      } else {
        // ADJUSTMENT_OUT: inventory loss → Miscellaneous Expense (6010)
        const miscExpenseAccount = await this.accounts.byNumber(tx, txn.tenantId, '6010');
        jeLines.push({ accountId: miscExpenseAccount.id, debit: lineTotal, credit: 0 });
        jeLines.push({ accountId: invControl.id, debit: 0, credit: lineTotal, variantId: line.variantId });
      }
    }

    await this.createJE(tx, {
      tenantId: txn.tenantId,
      entryNumber: documentNumber,
      date: entryDate,
      sourceType: 'TRANSACTION',
      sourceId: txn.id,
      description: `Adjustment - ${documentNumber}`,
      lines: jeLines,
    });

    await tx.transaction.update({
      where: { id: txn.id },
      data: { subtotal: adjustmentTotal, totalAmount: adjustmentTotal },
    });

    return this.fetchFullTransaction(tx, txn.id, txn.tenantId);
  }

  // ─── HELPERS ──────────────────────────────────────────────────────────────────

  /**
   * Calculate current stock for a variant from posted transaction lines.
   * PURCHASE and CUSTOMER_RETURN add stock; SALE and SUPPLIER_RETURN remove it.
   * ADJUSTMENT direction is parsed from TransactionLine.description.
   */
  async calculateVariantStock(tx: any, tenantId: string, variantId: string): Promise<number> {
    const [baseResult, adjustmentLines] = await Promise.all([
      tx.$queryRaw<[{ stock: bigint }]>`
        SELECT COALESCE(
          SUM(CASE WHEN t.type IN ('PURCHASE', 'CUSTOMER_RETURN') THEN tl.quantity ELSE 0 END) -
          SUM(CASE WHEN t.type IN ('SALE', 'SUPPLIER_RETURN') THEN tl.quantity ELSE 0 END)
        , 0) AS stock
        FROM transaction_lines tl
        JOIN transactions t ON t.id = tl.transaction_id
        WHERE tl.variant_id = ${variantId}::uuid
          AND tl.tenant_id = ${tenantId}::uuid
          AND t.status = 'POSTED'
          AND t.type != 'ADJUSTMENT'
      `,
      tx.transactionLine.findMany({
        where: { variantId, tenantId, transaction: { type: 'ADJUSTMENT', status: 'POSTED' } },
        select: { quantity: true, description: true },
      }),
    ]);

    const baseStock = Number(baseResult[0]?.stock ?? 0);
    let adjustmentNet = 0;
    for (const line of adjustmentLines) {
      const meta = this.parseAdjustmentMetadata(line.description);
      adjustmentNet += meta.direction === 'IN' ? line.quantity : -line.quantity;
    }
    return baseStock + adjustmentNet;
  }

  // ─── Void ────────────────────────────────────────────────────────────────────

  async voidTransaction(id: string, tenantId: string, userId: string | null): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const txn = await tx.transaction.findFirst({
        where: { id, tenantId },
        select: { id: true, status: true },
      });
      if (!txn) throw new NotFoundException('Transaction not found');
      if (txn.status !== 'POSTED') throw new BadRequestException('Only POSTED transactions can be voided');

      // 1. Mark transaction VOIDED
      await tx.transaction.update({
        where: { id },
        data: { status: 'VOIDED', voidedAt: new Date(), voidedBy: userId },
      });

      // 2. Find the original JE and mark it void
      const originalJE = await tx.journalEntry.findFirst({
        where: { tenantId, sourceType: 'TRANSACTION', sourceId: id, isVoid: false },
        include: { lines: true },
      });
      if (!originalJE) throw new NotFoundException('Journal entry not found for transaction');

      await tx.journalEntry.update({
        where: { id: originalJE.id },
        data: { isVoid: true },
      });

      // 3. Create reversal JE — swap debit/credit on every line, preserve subsidiary FKs
      await this.createJE(tx, {
        tenantId,
        entryNumber: `REV-${originalJE.entryNumber}`,
        date: new Date(),
        sourceType: 'TRANSACTION',
        sourceId: id,
        description: `VOID — ${originalJE.description}`,
        lines: originalJE.lines.map((l) => ({
          accountId:        l.accountId,
          debit:            Number(l.credit),
          credit:           Number(l.debit),
          customerId:       (l as any).customerId       ?? null,
          supplierId:       (l as any).supplierId       ?? null,
          variantId:        (l as any).variantId        ?? null,
          paymentAccountId: (l as any).paymentAccountId ?? null,
        })),
      });
    });
  }

  private async createJE(
    tx: any,
    params: {
      tenantId: string;
      entryNumber: string;
      date: Date;
      sourceType: string;
      sourceId: string;
      description: string;
      lines: Array<{
        accountId: string;
        debit: number;
        credit: number;
        description?: string;
        customerId?: string | null;
        supplierId?: string | null;
        variantId?: string | null;
        paymentAccountId?: string | null;
      }>;
    },
  ) {
    const totalDebit  = params.lines.reduce((s, l) => s + l.debit,  0);
    const totalCredit = params.lines.reduce((s, l) => s + l.credit, 0);
    if (Math.round(totalDebit) !== Math.round(totalCredit)) {
      throw new InternalServerErrorException(
        `Unbalanced journal entry "${params.entryNumber}": debit ${totalDebit} !== credit ${totalCredit}`,
      );
    }

    const je = await tx.journalEntry.create({
      data: {
        tenantId: params.tenantId,
        entryNumber: params.entryNumber,
        date: params.date,
        sourceType: params.sourceType as any,
        sourceId: params.sourceId,
        description: params.description,
        isVoid: false,
      },
    });
    await tx.journalEntryLine.createMany({
      data: params.lines.map((l) => ({
        journalEntryId: je.id,
        accountId: l.accountId,
        debit: l.debit,
        credit: l.credit,
        description: l.description ?? null,
        customerId: l.customerId ?? null,
        supplierId: l.supplierId ?? null,
        variantId: l.variantId ?? null,
        paymentAccountId: l.paymentAccountId ?? null,
      })),
    });
  }

  private async generateDocumentNumber(
    tx: any,
    tenantId: string,
    type: TransactionType,
    year: number,
  ): Promise<{ documentNumber: string; series: string }> {
    const prefixMap: Partial<Record<TransactionType, string>> = {
      PURCHASE: 'PUR',
      SALE: 'SAL',
      SUPPLIER_PAYMENT: 'SPY',
      CUSTOMER_PAYMENT: 'CPY',
      SUPPLIER_RETURN: 'SRN',
      CUSTOMER_RETURN: 'CRN',
      INTERNAL_TRANSFER: 'TRF',
      ADJUSTMENT: 'ADJ',
    };
    const series = String(year);
    const seqResult = await tx.$queryRaw<[{ last_value: number }]>`
      INSERT INTO document_sequences (id, tenant_id, transaction_type, last_value)
      VALUES (gen_random_uuid(), ${tenantId}::uuid, ${type}, 1)
      ON CONFLICT (tenant_id, transaction_type)
      DO UPDATE SET last_value = document_sequences.last_value + 1
      RETURNING last_value
    `;
    const seq = Number(seqResult[0].last_value);
    const prefix = prefixMap[type] ?? type.substring(0, 3);
    const documentNumber = `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
    return { documentNumber, series };
  }

  private async getReturnableQty(
    tx: any,
    sourceTransactionLineId: string,
    tenantId: string,
  ): Promise<number> {
    const sourceLine = await tx.transactionLine.findFirst({
      where: { id: sourceTransactionLineId, tenantId },
    });
    if (!sourceLine) throw new NotFoundException(`Source line ${sourceTransactionLineId} not found`);

    const result = await tx.$queryRaw<[{ returned: bigint }]>`
      SELECT COALESCE(SUM(tl.quantity), 0) AS returned
      FROM transaction_lines tl
      JOIN transactions t ON t.id = tl.transaction_id
      WHERE tl.source_transaction_line_id = ${sourceTransactionLineId}::uuid
        AND tl.tenant_id = ${tenantId}::uuid
        AND t.status = 'POSTED'
        AND t.type IN ('SUPPLIER_RETURN', 'CUSTOMER_RETURN')
    `;
    return sourceLine.quantity - Number(result[0]?.returned ?? 0);
  }

  private async autoAllocate(
    tx: any,
    txn: any,
    userId: string,
    docType: 'PURCHASE' | 'SALE',
  ) {
    const tenantId = txn.tenantId;
    let rows: Array<{ id: string; outstanding: bigint }>;

    if (docType === 'PURCHASE') {
      rows = await tx.$queryRaw<Array<{ id: string; outstanding: bigint }>>`
        SELECT t.id, t.total_amount - COALESCE(SUM(a.amount_applied), 0) AS outstanding
        FROM transactions t
        LEFT JOIN allocations a ON a.applies_to_transaction_id = t.id AND a.tenant_id = ${tenantId}::uuid
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.supplier_id = ${txn.supplierId}::uuid
          AND t.type = 'PURCHASE'
          AND t.status = 'POSTED'
        GROUP BY t.id, t.total_amount, t.transaction_date
        HAVING t.total_amount - COALESCE(SUM(a.amount_applied), 0) > 0
        ORDER BY t.transaction_date ASC
      `;
    } else {
      rows = await tx.$queryRaw<Array<{ id: string; outstanding: bigint }>>`
        SELECT t.id, t.total_amount - COALESCE(SUM(a.amount_applied), 0) AS outstanding
        FROM transactions t
        LEFT JOIN allocations a ON a.applies_to_transaction_id = t.id AND a.tenant_id = ${tenantId}::uuid
        WHERE t.tenant_id = ${tenantId}::uuid
          AND t.customer_id = ${txn.customerId}::uuid
          AND t.type = 'SALE'
          AND t.status = 'POSTED'
        GROUP BY t.id, t.total_amount, t.transaction_date
        HAVING t.total_amount - COALESCE(SUM(a.amount_applied), 0) > 0
        ORDER BY t.transaction_date ASC
      `;
    }

    let remaining = txn.totalAmount;
    for (const row of rows) {
      if (remaining <= 0) break;
      const outstanding = Number(row.outstanding);
      const apply = Math.min(remaining, outstanding);
      await tx.allocation.create({
        data: {
          tenantId,
          paymentTransactionId: txn.id,
          appliesToTransactionId: row.id,
          amountApplied: apply,
          createdBy: userId,
        },
      });
      remaining -= apply;
    }
  }

  private async applyManualAllocations(
    tx: any,
    txn: any,
    allocations: PaymentAllocationItemDto[],
    userId: string,
    docType: 'PURCHASE' | 'SALE',
  ) {
    const tenantId = txn.tenantId;
    const entityId = docType === 'PURCHASE' ? txn.supplierId : txn.customerId;

    const uniqueIds = new Set(allocations.map((a) => a.transactionId));
    if (uniqueIds.size !== allocations.length) {
      throw new UnprocessableEntityException('Duplicate transactionId in allocations array');
    }

    const totalRequested = allocations.reduce((sum, a) => sum + a.amount, 0);
    if (totalRequested > txn.totalAmount) {
      throw new UnprocessableEntityException('Total allocations exceed payment amount');
    }

    for (const alloc of allocations) {
      const doc = await tx.transaction.findFirst({
        where: { id: alloc.transactionId, tenantId, status: 'POSTED', type: docType },
      });
      if (!doc) {
        throw new UnprocessableEntityException(
          `Document ${alloc.transactionId} not found or not eligible`,
        );
      }
      if (docType === 'PURCHASE' && doc.supplierId !== entityId) {
        throw new UnprocessableEntityException(
          `Document ${alloc.transactionId} does not belong to this supplier`,
        );
      }
      if (docType === 'SALE' && doc.customerId !== entityId) {
        throw new UnprocessableEntityException(
          `Document ${alloc.transactionId} does not belong to this customer`,
        );
      }

      const allocResult = await tx.$queryRaw<Array<{ total_allocated: bigint }>>`
        SELECT COALESCE(SUM(amount_applied), 0) AS total_allocated
        FROM allocations
        WHERE applies_to_transaction_id = ${alloc.transactionId}::uuid
          AND tenant_id = ${tenantId}::uuid
      `;
      const totalAllocated = Number(allocResult[0]?.total_allocated ?? 0);
      const outstanding = doc.totalAmount - totalAllocated;

      if (alloc.amount > outstanding) {
        throw new UnprocessableEntityException(
          `Allocation amount ${alloc.amount} exceeds outstanding ${outstanding} for document ${alloc.transactionId}`,
        );
      }

      await tx.allocation.create({
        data: {
          tenantId,
          paymentTransactionId: txn.id,
          appliesToTransactionId: alloc.transactionId,
          amountApplied: alloc.amount,
          createdBy: userId,
        },
      });
    }
  }

  private async autoAllocateReturnToSourceDocuments(
    tx: any,
    txn: any,
    lines: Array<{ sourceTransactionLineId: string | null; lineTotal: number }>,
    userId: string,
    docType: 'PURCHASE' | 'SALE',
  ) {
    const tenantId = txn.tenantId;
    const amountsByDocument = new Map<string, number>();

    for (const line of lines) {
      if (!line.sourceTransactionLineId) continue;
      const sourceLine = await tx.transactionLine.findFirst({
        where: { id: line.sourceTransactionLineId, tenantId },
        select: { transactionId: true },
      });
      if (!sourceLine) {
        throw new NotFoundException(`Source line ${line.sourceTransactionLineId} not found`);
      }
      amountsByDocument.set(
        sourceLine.transactionId,
        (amountsByDocument.get(sourceLine.transactionId) ?? 0) + (line.lineTotal ?? 0),
      );
    }

    for (const [documentId, requestedAmount] of amountsByDocument) {
      const doc = await tx.transaction.findFirst({
        where: { id: documentId, tenantId, status: 'POSTED', type: docType },
        select: { id: true, totalAmount: true, supplierId: true, customerId: true },
      });
      if (!doc) {
        throw new UnprocessableEntityException(
          `Source document ${documentId} not found or not eligible for return settlement`,
        );
      }
      if (docType === 'PURCHASE' && doc.supplierId !== txn.supplierId) {
        throw new UnprocessableEntityException(
          `Source document ${documentId} does not belong to this supplier`,
        );
      }
      if (docType === 'SALE' && doc.customerId !== txn.customerId) {
        throw new UnprocessableEntityException(
          `Source document ${documentId} does not belong to this customer`,
        );
      }

      const outstandingRows = await tx.$queryRaw<Array<{ outstanding: bigint }>>`
        SELECT (
          t.total_amount - COALESCE(SUM(CASE WHEN settlement_t.id IS NOT NULL THEN a.amount_applied ELSE 0 END), 0)
        )::bigint AS outstanding
        FROM transactions t
        LEFT JOIN allocations a ON a.applies_to_transaction_id = t.id AND a.tenant_id = ${tenantId}::uuid
        LEFT JOIN transactions settlement_t ON settlement_t.id = a.payment_transaction_id AND settlement_t.status = 'POSTED'
        WHERE t.id = ${documentId}::uuid AND t.tenant_id = ${tenantId}::uuid
        GROUP BY t.id, t.total_amount
      `;

      const outstanding = Number(outstandingRows[0]?.outstanding ?? 0n);
      const amountToApply = Math.min(requestedAmount, outstanding);
      if (amountToApply <= 0) continue;

      await tx.allocation.create({
        data: {
          tenantId,
          paymentTransactionId: txn.id,
          appliesToTransactionId: documentId,
          amountApplied: amountToApply,
          createdBy: userId,
        },
      });
    }
  }

  private async fetchFullTransaction(tx: any, transactionId: string, tenantId: string) {
    return tx.transaction.findFirst({
      where: { id: transactionId, tenantId },
      include: {
        transactionLines: { include: { variant: { include: { product: true } } } },
        supplier: true,
        customer: true,
      },
    });
  }

  private isSerializationConflict(err: any) {
    return (
      err?.code === 'P2034' ||
      err?.meta?.code === '40001' ||
      String(err?.message).includes('40001')
    );
  }

  private async delay(ms: number) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private parseAdjustmentMetadata(description: string | null | undefined): {
    direction: 'IN' | 'OUT';
    unitCost?: number;
  } {
    try {
      const parsed = JSON.parse(description ?? '{}');
      const direction = parsed.direction === 'OUT' ? 'OUT' : 'IN';
      const unitCost = typeof parsed.unitCost === 'number' ? parsed.unitCost : undefined;
      return { direction, unitCost };
    } catch {
      const direction = (description ?? 'IN|').split('|')[0] === 'OUT' ? 'OUT' : 'IN';
      return { direction };
    }
  }
}
