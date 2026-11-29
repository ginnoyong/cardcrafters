import DemoClient from "./demo-client";

/**
 * Demo player entry — a QR code / link points here with the DEMO id.
 * The server component only unwraps the route param; everything else happens
 * client-side (socket join on the /demo namespace, greeting card, exit).
 */
export default async function DemoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <DemoClient id={id} />;
}
