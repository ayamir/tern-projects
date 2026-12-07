try {
  const response = await fetch("http://127.0.0.1:" + process.env.TP_SERVICE_PORT, {
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer " + process.env.TP_SERVICE_TOKEN, "content-type": "application/json" },
    body: JSON.stringify({ action: "ssh-connect" }),
  });
  if (!response.ok) throw new Error(await response.text());
} catch (error) {
  console.error("TP internal-server SSH:", (error as Error).message);
  process.exitCode = 1;
}
