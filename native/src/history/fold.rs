use std::rc::Rc;

use indexmap::IndexMap;
use serde_json::{Value, json};

use super::periods::{Level, period_level};
use super::records::{folded_unit, is_folded, join_records, series_key, sort_records};
use super::segments::{list_accounts, merge_coverage, or_empty, read_list, read_segments};
use crate::Error;
use crate::datasets::{Dataset, list_documents};
use crate::session::{Rewrite, Session, Update, transact};
use crate::values::{
    field, increment, is_equal, is_truthy, list_items, set_field, slice_chars, sort_values,
    take_chars, try_filter,
};

type Plan<'a> = (Value, String, Rewrite<'a>);
type Segments = Vec<(String, Value)>;
type Pick<'a> = Box<dyn Fn(&Value, Rc<Segments>) -> Result<Vec<Plan<'a>>, Error> + 'a>;

fn group_by_series(records: Vec<Value>) -> Result<IndexMap<String, Vec<Value>>, Error> {
    let mut groups: IndexMap<String, Vec<Value>> = IndexMap::new();
    for record in records {
        groups.entry(series_key(&record)?).or_default().push(record);
    }
    Ok(groups)
}

fn merge_units(base: Option<&Value>, units: Vec<String>) -> Result<Vec<Value>, Error> {
    let earlier = match base.map(|base| base.get("folded")) {
        Some(Some(folded)) => list_items(folded)?,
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
        if !every.iter().any(|known| is_equal(known, &unit)) {
            every.push(unit);
        }
    }
    sort_values(every)
}

fn fold_series(period: &str, base: Option<&Value>, finer: Vec<Value>) -> Result<Value, Error> {
    let every: Vec<Value> = base
        .cloned()
        .into_iter()
        .chain(finer.iter().cloned())
        .collect();
    let total = join_records(&every)?;
    let own = Value::from(period);
    let units = finer
        .iter()
        .map(|record| {
            folded_unit(
                &own,
                field(record, "period")?.as_str().ok_or(Error::Invalid)?,
            )
        })
        .collect::<Result<Vec<_>, Error>>()?;
    let revision = increment(field(&total, "revision")?)?;
    let total = set_field(&total, "period", own)?;
    let total = set_field(&total, "folded", Value::Array(merge_units(base, units)?))?;
    set_field(&total, "revision", revision)
}

fn fold_into(
    period: &str,
    consolidated: Vec<Value>,
    finer: Vec<Value>,
) -> Result<Vec<Value>, Error> {
    let fresh = try_filter(finer, |record| Ok(!is_folded(&consolidated, record)?))?;
    let groups = group_by_series(fresh)?;
    let mut bases: IndexMap<String, Value> = IndexMap::new();
    for record in &consolidated {
        bases
            .entry(series_key(record)?)
            .or_insert_with(|| record.clone());
    }
    let mut out = try_filter(consolidated, |record| {
        Ok(!groups.contains_key(&series_key(record)?))
    })?;
    for (series, records) in groups {
        let base = bases.get(&series).filter(|base| is_truthy(Some(base)));
        out.push(fold_series(period, base, records)?);
    }
    Ok(out)
}

fn is_day(record: &Value) -> Result<bool, Error> {
    Ok(period_level(field(record, "period")?)? == Level::Day)
}

fn has_days(segment: &Value) -> Result<bool, Error> {
    for record in read_list(segment, "records")? {
        if is_day(&record)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn fold_month(segment: &Value, month: &str) -> Result<Value, Error> {
    if !has_days(segment)? {
        return Ok(segment.clone());
    }
    let (mut days, mut months) = (Vec::new(), Vec::new());
    for record in read_list(segment, "records")? {
        if is_day(&record)? {
            days.push(record)
        } else {
            months.push(record)
        }
    }
    set_field(
        segment,
        "records",
        Value::Array(sort_records(fold_into(month, months, days)?)?),
    )
}

fn parse_number(text: &str) -> Result<i64, Error> {
    text.trim().parse().map_err(|_| Error::Invalid)
}

fn subtract_months(month: &str, count: i64) -> Result<String, Error> {
    let index = parse_number(take_chars(month, 4))? * 12 + parse_number(slice_chars(month, 5, 7))?
        - 1
        - count;
    Ok(format!(
        "{}-{:02}",
        index.div_euclid(12),
        index.rem_euclid(12) + 1
    ))
}

fn plan_accounts<'a>(
    session: &Session<'_>,
    dataset: &Dataset,
    account: Option<&Value>,
    pick: &Pick<'a>,
) -> Result<Vec<Plan<'a>>, Error> {
    let accounts = match account.filter(|account| is_truthy(Some(account))) {
        Some(account) => vec![account.clone()],
        None => list_accounts(session, dataset)?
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

fn apply_plans(
    session: &Session<'_>,
    dataset: &Dataset,
    plans: Vec<Plan<'_>>,
) -> Result<usize, Error> {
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

fn plan_months<'a>(before: String) -> Pick<'a> {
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

pub(crate) fn consolidate(
    session: &Session<'_>,
    dataset: &Dataset,
    month: &str,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let plans = plan_accounts(session, dataset, account, &plan_months(month.to_string()))?;
    apply_plans(session, dataset, plans)
}

fn fold_year(year: &str, months: &Segments, current: Option<Value>) -> Result<Value, Error> {
    let mut monthly = Vec::new();
    let (mut spans, mut stones) = (Vec::new(), Vec::new());
    for (one, segment) in months {
        monthly.extend(read_list(&fold_month(segment, one)?, "records")?);
    }
    for (_, segment) in months {
        spans.extend(read_list(segment, "coverage")?);
        stones.extend(read_list(segment, "tombstones")?);
    }
    let base = or_empty(current);
    let records = sort_records(fold_into(year, read_list(&base, "records")?, monthly)?)?;
    let coverage = merge_coverage([read_list(&base, "coverage")?, spans].concat())?;
    let tombstones = [read_list(&base, "tombstones")?, stones].concat();
    Ok(json!({ "records": records, "coverage": coverage, "tombstones": tombstones }))
}

fn plan_years<'a>(before: String) -> Pick<'a> {
    Box::new(move |account, segments| {
        let months: Segments = segments
            .iter()
            .filter(|(one, _)| {
                one.chars().count() == 7
                    && format!("{}-12", take_chars(one, 4)).as_str() < before.as_str()
            })
            .cloned()
            .collect();
        let mut years: Vec<String> = Vec::new();
        for (one, _) in &months {
            let year = take_chars(one, 4).to_string();
            if !years.contains(&year) {
                years.push(year);
            }
        }
        let mut plans = Vec::new();
        for year in years {
            let own: Segments = months
                .iter()
                .filter(|(one, _)| take_chars(one, 4) == year)
                .cloned()
                .collect();
            let gone = own.clone();
            let folded = year.clone();
            let fold = move |current| fold_year(&folded, &own, current).map(Some);
            plans.push((account.clone(), year, Box::new(fold) as Rewrite<'a>));
            for (one, _) in gone {
                plans.push((account.clone(), one, Box::new(|_| Ok(None))));
            }
        }
        Ok(plans)
    })
}

fn plan_retention<'a>(daily: i64, monthly: i64, now: &str) -> Result<Pick<'a>, Error> {
    let to_years = plan_years(subtract_months(now, monthly)?);
    let to_months = plan_months(subtract_months(now, daily)?);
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

pub(crate) fn retain(
    session: &Session<'_>,
    dataset: &Dataset,
    kept: (i64, i64),
    month: &str,
    account: Option<&Value>,
) -> Result<usize, Error> {
    let (daily, monthly) = kept;
    let plans = plan_accounts(
        session,
        dataset,
        account,
        &plan_retention(daily, monthly, month)?,
    )?;
    apply_plans(session, dataset, plans)
}
