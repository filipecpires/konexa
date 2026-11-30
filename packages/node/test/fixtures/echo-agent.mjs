// CLI falso para testes: lê o prompt do stdin e ecoa o bloco de dado remoto.
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  if (process.argv.includes("--sleep")) {
    setTimeout(() => {}, 60_000);
    return;
  }
  if (process.argv.includes("--fail")) process.exit(3);
  const m = input.match(/<<<KONEXA_DADO_REMOTO_[0-9a-f]+>>>\n([\s\S]*)\n<<<FIM_KONEXA_DADO_REMOTO_/);
  const warned = input.includes("AVISO DE SEGURANÇA");
  process.stdout.write(`ECHO[${warned ? "avisado" : "sem-aviso"}][pai=${process.env.KONEXA_PARENT_TASK ?? ""}]: ${m ? m[1] : "?"}\n`);
});
