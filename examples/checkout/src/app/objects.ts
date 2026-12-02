import { registerObjects } from "@durable-machines/inspector";
import { CloudIcon, CreditCardIcon, ReceiptIcon, ShoppingCartIcon } from "@phosphor-icons/react";

registerObjects({
  Order: { icon: ShoppingCartIcon, name: "Order", purpose: "One per checkout: the cart, the address and the order's state" },
  Payment: { icon: ReceiptIcon, name: "Payment", purpose: "One per order: charges the card and answers PAID or FAIL" },
  provider: { icon: CreditCardIcon, name: "Payment provider", purpose: "Charges and refunds cards" },
  Worker: { icon: CloudIcon, name: "Worker", purpose: "Takes your commands" },
});
