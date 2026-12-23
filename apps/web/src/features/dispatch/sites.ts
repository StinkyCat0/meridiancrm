import type { DispatchStop } from "@meridian/contracts";

export interface DispatchSite {
  key: string;
  number: number;
  customerName: string;
  address: string;
  stops: DispatchStop[];
  nextStart: string | null;
}

/**
 * Groups the day's stops into customer sites (one per customer + address),
 * numbered in visit order so map pins and the locations list agree.
 */
export function buildSites(stops: DispatchStop[]): DispatchSite[] {
  const sites = new Map<string, DispatchSite>();
  for (const stop of stops) {
    const key = `${stop.customerName}|${stop.address}`;
    const site = sites.get(key) ?? {
      key,
      number: 0,
      customerName: stop.customerName,
      address: stop.address,
      stops: [],
      nextStart: null,
    };
    site.stops.push(stop);
    if (
      stop.scheduledStart &&
      (!site.nextStart || stop.scheduledStart < site.nextStart)
    ) {
      site.nextStart = stop.scheduledStart;
    }
    sites.set(key, site);
  }
  const list = [...sites.values()];
  list.sort((a, b) => (a.nextStart ?? "").localeCompare(b.nextStart ?? ""));
  list.forEach((site, index) => {
    site.number = index + 1;
  });
  return list;
}

export function siteNumberByJob(stops: DispatchStop[]): Map<string, number> {
  const numbers = new Map<string, number>();
  for (const site of buildSites(stops)) {
    for (const stop of site.stops) numbers.set(stop.jobId, site.number);
  }
  return numbers;
}
