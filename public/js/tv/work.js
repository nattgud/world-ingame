/*
 * work.js – Tidsbudget per bildruta för tyngre bakgrundsjobb.
 *
 * Jobb som inte måste bli klara i just den här bildrutan (avkoda höjddata, bygga terrängrutor, ta nya
 * texturer i bruk, räkna ljusens höjder, bygga om byggnaderna) delas upp i små bitar och gör bara så mycket
 * som ryms i budgeten. Varje jobb får ändå göra minst en liten bit per bildruta, så att inget står still.
 * Då blir det inga hack när mycket laddas på en gång – det tar bara lite längre tid innan allt är klart.
 * Den automatiska kvaliteten (main.js) sänker budgeten när bildrutorna blir för långa och höjer den
 * när det finns marginal.
 */
export const work = {
  ms: 4,                 // budget per bildruta (ms)
  end: 0,
  begin() { this.end = performance.now() + this.ms; },
  ok() { return performance.now() < this.end; },
};
