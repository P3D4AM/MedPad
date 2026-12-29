module.exports=[82345,E=>{"use strict";E.i(10657);let T=`CREATE TABLE IF NOT EXISTS "PlannedVisitGroup" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "title" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "scheduledAt" DATETIME NOT NULL,
  "durationMin" INTEGER NOT NULL DEFAULT 30,
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "note" TEXT,
  "createdById" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlannedVisitGroup_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`,I=`CREATE TABLE IF NOT EXISTS "PlannedVisitGroupItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "groupId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "plannedVisitId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'created',
  "errorReason" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlannedVisitGroupItem_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "PlannedVisitGroup" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "PlannedVisitGroupItem_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`;E.s(["PLANNED_VISIT_GROUP_DDL",0,T,"PLANNED_VISIT_GROUP_INDEX_DDL",0,'CREATE INDEX IF NOT EXISTS "PlannedVisitGroup_employeeId_idx" ON "PlannedVisitGroup"("employeeId")',"PLANNED_VISIT_GROUP_ITEM_CUSTOMER_INDEX_DDL",0,'CREATE INDEX IF NOT EXISTS "PlannedVisitGroupItem_customerId_idx" ON "PlannedVisitGroupItem"("customerId")',"PLANNED_VISIT_GROUP_ITEM_DDL",0,I,"PLANNED_VISIT_GROUP_ITEM_INDEX_DDL",0,'CREATE INDEX IF NOT EXISTS "PlannedVisitGroupItem_groupId_idx" ON "PlannedVisitGroupItem"("groupId")',"PLANNED_VISIT_GROUP_ITEM_UNIQUE_DDL",0,'CREATE UNIQUE INDEX IF NOT EXISTS "PlannedVisitGroupItem_plannedVisitId_key" ON "PlannedVisitGroupItem"("plannedVisitId")'],82345)}];

//# sourceMappingURL=src_lib_planned-visit-group_ts_027waa33rn23e._.js.map