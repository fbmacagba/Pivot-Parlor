import { Link } from "react-router";
import { Button } from "~/components/ui/Button";
import { withShopId } from "~/lib/pageShop";
import { useShopHref } from "~/lib/useShopHref";
import { canTakePayment } from "./takePayment";

/**
 * "Take payment": a link to the till in booking mode (?booking=), for a
 * booking the server will take payment for. The admin link carries the shop
 * the page is for, so a developer stays on it; the staff link carries the
 * developer's shop and staff member the way every staff link does.
 */
export function TakePaymentButton({
  bookingId,
  status,
  area,
  shopId,
  size = "default",
}: {
  bookingId: string;
  status: string;
  area: "admin" | "staff";
  /** The shop an admin page is for (a developer's choice); unused for staff. */
  shopId?: string | null;
  size?: "default" | "sm";
}) {
  const shopHref = useShopHref();
  if (!canTakePayment(status)) return null;
  const path = `/${area}/pos?booking=${encodeURIComponent(bookingId)}`;
  const to = area === "admin" ? withShopId(path, shopId) : shopHref(path);
  return (
    <Button asChild size={size}>
      <Link to={to}>Take payment</Link>
    </Button>
  );
}
