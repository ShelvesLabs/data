//! Folding finer periods into coarser ones: days into months, months into years.

use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::{Value, json};

use super::periods::{Level, level_of};
use super::records::{is_held, join_all, ordered, series_of, unit_in};
use super::segments::{accounts_of, list_of, merged_coverage, or_empty, read_segments};
use crate::Error;
use crate::datasets::{Dataset, list_documents};
use crate::session::{Rewrite, Session, Update, transact};
use crate::values::{between, equal, field, head, is_truthy, items, kept, plus_one, sorted, with};

/// One segment of one account and what it becomes.
type Plan<'a> = (Value, String, Rewrite<'a>);
type Segments = Vec<(String, Value)>;
type Pick<'a> = Box<dyn Fn(&Value, Rc<Segments>) -> Result<Vec<Plan<'a>>, Error> + 'a>;

fn by_series(records: Vec<Value>) -> Result<IndexMap<String, Vec<Value>>, Error> {
    let mut groups: IndexMap<String, Vec<Value>> = IndexMap::new();
    for record in records {
        groups.entry(series_of(&record)?).or_default().push(record);
    }
    Ok(groups)
}

fn folded(base: Option<&Value>, units: Vec<String>) -> Result<Vec<Value>, Error> {
    let earlier = match base.map(|base| base.get("folded")) {
        Some(Some(folded)) => items(folded)?,
        _ => Vec::new(),
    };
    let mut every: Vec<Value> = Vec::new();
    for unit in earlier
        .into_iter()
        .chain(units.into_iter().map(Value::from))
    {
        if unit.is_array() || unit.is_object() {
            return Err(Error::Invalid);
        }
        if !every.iter().any(|known| equal(known, &unit)) {
            every.push(unit);
        }
    }
    sorted(every)
}

fn fold_series(period: &str, base: Option<&Value>, finer: Vec<Value>) -> Result<Value, Error> {
    let every: Vec<Value> = base
        .cloned()
        .into_iter()
        .chain(finer.iter().cloned())
        .collect();
    let total = join_all(&every)?;
    let own = Value::from(period);
    let units = finer
        .iter()
        .map(|record| {
            unit_in(
                &own,
                field(record, "period")?.as_str().ok_or(Error::Invalid)?,
            )
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let revision = plus_one(field(&total, "revision")?)?;
    let total = with(&total, "period", own)?;
    let total = with(&total, "folded", Value::Array(folded(base, units)?))?;
    with(&total, "revision", revision)
}

// Finer records a consolidated one already holds are dropped; the rest join it.
fn fold_into(
    period: &str,
    consolidated: Vec<Value>,
    finer: Vec<Value>,
) -> Result<Vec<Value>, Error> {
    let fresh = kept(finer, |record| Ok(!is_held(&consolidated, record)?))?;
    let groups = by_series(fresh)?;
    let mut bases: IndexMap<String, Value> = IndexMap::new();
    for record in &consolidated {
        bases
            .entry(series_of(record)?)
            .or_insert_with(|| record.clone());
    }
    let mut out = kept(consolidated, |record| {
        Ok(!groups.contains_key(&series_of(record)?))
    })?;
    for (series, records) in groups {
        let base = bases.get(&series).filter(|base| is_truthy(Some(base)));
        out.push(fold_series(period, base, records)?);
    }
    Ok(out)
}

fn is_day(record: &Value) -> Result<bool, Error> {
    Ok(level_of(field(record, "period")?)? == Level::Day)
}

fn has_days(segment: &Value) -> Result<bool, Error> {
    for record in list_of(segment, "records")? {
        if is_day(&record)? {
            return Ok(true);
        }
    }
    Ok(false)
}

/// A month's segment with its days folded into one monthly record per series that names them.
pub(crate) fn fold_month(segment: &Value, month: &str) -> Result<Value, Error> {
    if !has_days(segment)? {
        return Ok(segment.clone());
    }
    let (mut days, mut months) = (Vec::new(), Vec::new());
    for record in list_of(segment, "records")? {
        if is_day(&record)? {
            days.push(record)
        } else {
            months.push(record)
        }
    }
    with(
        segment,
        "records",
        Value::Array(ordered(fold_into(month, months, days)?)?),
    )
}

fn number(text: &str) -> Result<i64, Error> {
    text.trim().parse().map_err(|_| Error::Invalid)
}

/// The month `count` months before another.
pub(crate) fn months_before(month: &str, count: i64) -> Result<String, Error> {
    let index = number(head(month, 4))? * 12 + number(between(month, 5, 7))? - 1 - count;
    Ok(format!(
        "{}-{:02}",
        index.div_euclid(12),
        index.rem_euclid(12) + 1
    ))
}

fn planned<'a>(
    session: &Session<'_>,
    dataset: &Dataset,
    account: Option<&Value>,
    pick: &Pick<'a>,
) -> Result<Vec<Plan<'a>>, Error> {
    let accounts = match account.filter(|account| is_truthy(Some(account))) {
        Some(account) => vec![account.clone()],
        None => accounts_of(session, dataset)?
            .into_iter()
            .map(Value::from)
            .collect(),
    };
    let mut plans = Vec::new();
    for one in accounts {
        let ids = list_documents(session.records.as_ref(), dataset, &one)?;
        plans.extend(pick(
            &one,
            Rc::new(read_segments(session, dataset, &one, &ids)?),
        )?);
    }
    Ok(plans)
}

fn applied(session: &Session<'_>, dataset: &Dataset, plans: Vec<Plan<'_>>) -> Result<usize, Error> {
    let count = plans.len();
    let updates = plans
        .into_iter()
        .map(|(account, id, rewrite)| Update {
            account,
            id: Value::from(id),
            rewrite,
        })
        .collect();
    transact(session, dataset, updates)?;
    Ok(count)
}

fn months_to_fold<'a>(before: String) -> Pick<'a> {
    Box::new(move |account, segments| {
        let mut plans: Vec<Plan<'a>> = Vec::new();
        for (one, segment) in segments.iter() {
            if one.chars().count() == 7 && one.as_str() < before.as_str() && has_days(segment)? {
                let month = one.clone();
                let rewrite = move |current| fold_month(&or_empty(current), &month).map(Some);
                plans.push((account.clone(), one.clone(), Box::new(rewrite)));
            }
        }
        Ok(plans)
    })
}

/// Folds the daily records of the months before `month` into monthly ones, in one commit.
pub(crate) fn consolidate(
    session: &Session<'_>,
    dataset: &Dataset,
    month: &str,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let plans = planned(
        session,
        dataset,
        account,
        &months_to_fold(month.to_string()),
    )?;
    applied(session, dataset, plans)
}

/// A year's segment with its months' records folded into one yearly record per series.
fn fold_year(year: &str, months: &Segments, current: Option<Value>) -> Result<Value, Error> {
    let mut monthly = Vec::new();
    let (mut spans, mut stones) = (Vec::new(), Vec::new());
    for (one, segment) in months {
        monthly.extend(list_of(&fold_month(segment, one)?, "records")?);
    }
    for (_, segment) in months {
        spans.extend(list_of(segment, "coverage")?);
        stones.extend(list_of(segment, "tombstones")?);
    }
    let base = or_empty(current);
    let records = ordered(fold_into(year, list_of(&base, "records")?, monthly)?)?;
    let coverage = merged_coverage([list_of(&base, "coverage")?, spans].concat())?;
    let tombstones = [list_of(&base, "tombstones")?, stones].concat();
    Ok(json!({ "records": records, "coverage": coverage, "tombstones": tombstones }))
}

fn year_plans<'a>(account: &Value, year: String, own: Segments) -> Vec<Plan<'a>> {
    let ids: Vec<String> = own.iter().map(|(one, _)| one.clone()).collect();
    let folded = year.clone();
    let fold = move |current| fold_year(&folded, &own, current).map(Some);
    let mut plans: Vec<Plan<'a>> = vec![(account.clone(), year, Box::new(fold))];
    for one in ids {
        plans.push((account.clone(), one, Box::new(|_| Ok(None))));
    }
    plans
}

fn years_to_fold<'a>(before: String) -> Pick<'a> {
    Box::new(move |account, segments| {
        let months: Segments = segments
            .iter()
            .filter(|(one, _)| {
                one.chars().count() == 7
                    && format!("{}-12", head(one, 4)).as_str() < before.as_str()
            })
            .cloned()
            .collect();
        let mut years: Vec<String> = Vec::new();
        for (one, _) in &months {
            let year = head(one, 4).to_string();
            if !years.contains(&year) {
                years.push(year);
            }
        }
        let mut plans = Vec::new();
        for year in years {
            let own = months
                .iter()
                .filter(|(one, _)| head(one, 4) == year)
                .cloned()
                .collect();
            plans.extend(year_plans(account, year, own));
        }
        Ok(plans)
    })
}

fn retained<'a>(daily: i64, monthly: i64, now: &str) -> Result<Pick<'a>, Error> {
    let to_years = years_to_fold(months_before(now, monthly)?);
    let to_months = months_to_fold(months_before(now, daily)?);
    Ok(Box::new(move |account, segments| {
        let mut plans = to_years(account, Rc::clone(&segments))?;
        let taken: Vec<String> = plans.iter().map(|(_, one, _)| one.clone()).collect();
        let months = to_months(account, segments)?;
        plans.extend(
            months
                .into_iter()
                .filter(|(_, one, _)| !taken.contains(one)),
        );
        Ok(plans)
    }))
}

/// Months past `daily` fold their days and whole years past `monthly` fold their months, in one
/// commit, so no value is dropped. Answers how many segments it changed.
pub(crate) fn retain(
    session: &Session<'_>,
    dataset: &Dataset,
    kept: (i64, i64),
    month: &str,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let (daily, monthly) = kept;
    let plans = planned(session, dataset, account, &retained(daily, monthly, month)?)?;
    applied(session, dataset, plans)
}
