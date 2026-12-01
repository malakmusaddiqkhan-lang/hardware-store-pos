import { NextResponse } from "next/server";
import { db } from "@/lib/db";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id: saleId } = await params;
    const body = await request.json();
    const { itemId, returnQuantity } = body; // e.g., which sale item and how many quantities are returned

    const qtyToReturn = Number(returnQuantity);
    if (!qtyToReturn || qtyToReturn <= 0) {
      return NextResponse.json({ error: "Invalid return quantity" }, { status: 400 });
    }

    // 1. Fetch the sale item and its parent sale
    const saleItem = await db.saleItem.findUnique({
      where: { id: itemId },
      include: { product: true, sale: true },
    });

    if (!saleItem || saleItem.saleId !== saleId) {
      return NextResponse.json({ error: "Sale item not found" }, { status: 404 });
    }

    if (qtyToReturn > saleItem.quantity) {
      return NextResponse.json(
        { error: "Return quantity cannot exceed purchased quantity" },
        { status: 400 }
      );
    }

    // Calculate refund amount proportional to the returned quantity
    const unitPrice = Number(saleItem.unitPrice);
    const refundAmount = unitPrice * qtyToReturn;

    // 2. Perform database updates in a transaction (Restock + Update Sale + Update Khaata)
    const result = await db.$transaction(async (tx) => {
      // A. Increase product stock back
      await tx.product.update({
        where: { id: saleItem.productId },
        data: {
          stockQuantity: {
            increment: qtyToReturn,
          },
        },
      });

      // B. Update the specific sale item quantity & total price (or delete if fully returned)
      const newQuantity = saleItem.quantity - qtyToReturn;
      const newTotalPrice = Math.max(0, Number(saleItem.totalPrice) - refundAmount);

      if (newQuantity === 0) {
        await tx.saleItem.delete({
          where: { id: itemId },
        });
      } else {
        await tx.saleItem.update({
          where: { id: itemId },
          data: {
            quantity: newQuantity,
            totalPrice: newTotalPrice,
          },
        });
      }

      // C. Update the parent Sale totals (reduce grandTotal, dueAmount, and any excess cash paidAmount)
      const sale = saleItem.sale;
      const currentGrandTotal = Number(sale.grandTotal || 0);
      const currentDueAmount = Number(sale.dueAmount || 0);
      const currentPaidAmount = Number(sale.paidAmount || 0);

      const khaataReduction = Math.min(currentDueAmount, refundAmount);
      const cashRefund = Math.max(0, refundAmount - khaataReduction);

      const updatedGrandTotal = Math.max(0, currentGrandTotal - refundAmount);
      const updatedDueAmount = Math.max(0, currentDueAmount - khaataReduction);
      const updatedPaidAmount = Math.max(0, currentPaidAmount - cashRefund);

      const updatedPaymentStatus =
        updatedDueAmount <= 0
          ? "PAID"
          : updatedPaidAmount > 0
            ? "PARTIAL"
            : sale.paymentStatus;

      await tx.sale.update({
        where: { id: saleId },
        data: {
          grandTotal: updatedGrandTotal,
          dueAmount: updatedDueAmount,
          paidAmount: updatedPaidAmount,
          paymentStatus: updatedPaymentStatus,
        },
      });

      // D. Reduce linked Customer's Khaata balance by the returned Khaata portion
      let updatedCustomerBalance: number | null = null;
      if (sale.customerId && khaataReduction > 0) {
        const customer = await tx.customer.findUnique({
          where: { id: sale.customerId },
          select: { currentBalance: true },
        });

        if (customer) {
          const nextBalance = Math.max(
            0,
            Number(customer.currentBalance || 0) - khaataReduction
          );
          const updatedCustomer = await tx.customer.update({
            where: { id: sale.customerId },
            data: {
              currentBalance: nextBalance,
            },
            select: { currentBalance: true },
          });
          updatedCustomerBalance = Number(updatedCustomer.currentBalance);
        }
      }

      return {
        khaataReduction,
        updatedCustomerBalance,
      };
    });

    return NextResponse.json(
      {
        success: true,
        message: "Product return processed and Khaata updated successfully",
        khaataReducedBy: result.khaataReduction,
        updatedCustomerBalance: result.updatedCustomerBalance,
      },
      { status: 200 }
    );
  } catch (error) {
    console.error("Error processing return:", error);
    return NextResponse.json({ error: "Failed to process return" }, { status: 500 });
  }
}