module.exports=[24868,(E,T,N)=>{T.exports=E.x("fs/promises",()=>require("fs/promises"))},14747,(E,T,N)=>{T.exports=E.x("path",()=>require("path"))},85150,E=>{"use strict";E.i(24868);var T=E.i(14747);let N=`CREATE TABLE IF NOT EXISTS "CheckinPhoto" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checkinId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  "mime" TEXT NOT NULL,
  "sizeBytes" INTEGER NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckinPhoto_checkinId_fkey" FOREIGN KEY ("checkinId") REFERENCES "Checkin" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`;T.default.join(process.cwd(),"uploads","photo"),E.s(["CHECKIN_PHOTO_CHECKIN_INDEX_DDL",0,'CREATE INDEX IF NOT EXISTS "CheckinPhoto_checkinId_idx" ON "CheckinPhoto"("checkinId")',"CHECKIN_PHOTO_DDL",0,N,"CHECKIN_PHOTO_PATH_INDEX_DDL",0,'CREATE UNIQUE INDEX IF NOT EXISTS "CheckinPhoto_path_key" ON "CheckinPhoto"("path")'])}];

//# sourceMappingURL=%5Broot-of-the-server%5D__0l0o1llwxjgj8._.js.map